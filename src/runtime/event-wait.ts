import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';

import type { DispatchLifecycleEvent } from '../daemon/worker-daemon.js';
import {
  canonicalHookSourceKey,
  importHookFile,
} from '../ingress/hook-file.js';
import type { IdentityStore } from '../store/identity/store.js';
import { ObservationStore } from '../store/observations/store.js';
import type { ObservationCompletionState } from '../store/observations/types.js';
import { waitForLifecycleEvents } from './lifecycle-event-wait.js';
import {
  inspectTerminalScreen,
  readBoundedLastAssistantTurn,
} from './output-visibility.js';
import { discoverRexCapabilities } from './rex-capabilities.js';
import { getOwnedRexWorkspace } from './rex-workspace.js';
import { listChildWorkers } from './worker-ownership.js';

export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_WAIT_POLL_MS = 150;

export type EventWaitTargetState = ObservationCompletionState;

export type EventWaitRequest = Readonly<{
  afterCompletionSeq?: number;
  afterEventId?: string;
  agentId?: string;
  children?: 'all' | 'any';
  hookStateDir?: string;
  hostId?: string;
  includeScreen?: boolean;
  includeTranscript?: boolean;
  limit?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  until: readonly EventWaitTargetState[];
}>;

export type EventWaitTargetSnapshot = Readonly<{
  blockId: string | null;
  completionSeq: number;
  conversationId: string;
  lastSeenCompletionSeq: number;
  matched: boolean;
  screenText?: string | null;
  sessionId: string | null;
  state: ObservationCompletionState;
  transcriptText?: string | null;
}>;

export type EventWaitResult = Readonly<{
  children: readonly EventWaitTargetSnapshot[];
  elapsedMs: number;
  events?: readonly DispatchLifecycleEvent[];
  matched: boolean;
  mode: 'children_all' | 'children_any' | 'lifecycle' | 'single';
  nextEventId?: string;
  target: EventWaitTargetSnapshot;
  timedOut: boolean;
  until: readonly EventWaitTargetState[];
}>;

const defaultHookStateDir = (): string => {
  if (process.env.DISPATCH_HOOK_STATE_DIR) {
    return process.env.DISPATCH_HOOK_STATE_DIR;
  }
  const stateRoot =
    process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state');
  return join(stateRoot, 'dispatch-next/hooks');
};

const importTodaysHooksForWait = (
  observations: ObservationStore,
  hostId: string,
  hookStateDir?: string
): void => {
  const dir = hookStateDir ?? defaultHookStateDir();
  const day = new Date().toISOString().slice(0, 10);
  const path = join(dir, `${day}.jsonl`);
  if (!existsSync(path)) {
    return;
  }
  for (const provider of ['codex', 'claude'] as const) {
    importHookFile(observations, {
      hostId,
      key: canonicalHookSourceKey(provider, path, day),
      path,
      profileKey: 'default',
      provider,
    });
  }
};

const latestTranscriptPath = (
  identity: IdentityStore,
  conversationId: string
): string | null => {
  const rows = identity
    .databaseConnection()
    .query<{ metadata_json: string }, [string]>(
      `SELECT metadata_json FROM observation_events
       WHERE conversation_id = ? AND kind = 'native'
       ORDER BY sequence DESC
       LIMIT 10`
    )
    .all(conversationId);
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.metadata_json) as Record<string, unknown>;
      if (typeof parsed.transcript_path === 'string') {
        return parsed.transcript_path;
      }
    } catch {
      // Ignore malformed metadata rows.
    }
  }
  return null;
};

const matchesTarget = (input: {
  afterCompletionSeq?: number;
  completionSeq: number;
  state: ObservationCompletionState;
  untilSet: ReadonlySet<EventWaitTargetState>;
}): boolean => {
  // Never match 'unknown' unless explicitly requested in `until`.
  if (input.state === 'unknown' && !input.untilSet.has('unknown')) {
    return false;
  }
  if (!input.untilSet.has(input.state)) {
    return false;
  }
  if (
    input.state === 'done' &&
    input.afterCompletionSeq !== undefined &&
    input.completionSeq <= input.afterCompletionSeq
  ) {
    return false;
  }
  return true;
};

const snapshotConversation = (
  identity: IdentityStore,
  observations: ObservationStore,
  conversationId: string,
  untilSet: ReadonlySet<EventWaitTargetState>,
  afterCompletionSeq?: number
): EventWaitTargetSnapshot => {
  const bindingRes = identity.currentBinding(conversationId);
  const binding = bindingRes.isOk() ? bindingRes.value : null;
  const activeBinding =
    binding !== null && binding.endedAt === null ? binding : null;

  const projRes = observations.getProjection(conversationId);
  let state: ObservationCompletionState = 'unknown';
  let completionSeq = 0;
  let lastSeenCompletionSeq = 0;
  if (projRes.isOk()) {
    ({ state } = projRes.value.completion);
    ({ completionSeq } = projRes.value.completion);
    ({ lastSeenCompletionSeq } = projRes.value.completion);
  } else if (binding !== null && binding.endedAt !== null) {
    // Ended binding with no active observation projection is exited.
    state = 'exited';
  }

  // If the binding has explicitly ended, reflect exited even if an older
  // observation hadn't emitted SessionEnd.
  if (binding !== null && binding.endedAt !== null && state !== 'exited') {
    state = 'exited';
  }

  return {
    blockId: activeBinding?.rexBlockId ?? binding?.rexBlockId ?? null,
    completionSeq,
    conversationId,
    lastSeenCompletionSeq,
    matched: matchesTarget({
      afterCompletionSeq,
      completionSeq,
      state,
      untilSet,
    }),
    sessionId: activeBinding?.rexSessionId ?? binding?.rexSessionId ?? null,
    state,
  };
};

const readVerifiedManagedScreen = (
  identity: IdentityStore,
  conversationId: string
): string | null => {
  const bindingRes = identity.currentBinding(conversationId);
  const binding = bindingRes.isOk() ? bindingRes.value : null;
  if (
    binding === null ||
    binding.endedAt !== null ||
    binding.authority !== 'manage' ||
    binding.rexServer === null ||
    binding.rexBlockId === null
  ) {
    return null;
  }
  const workspace = getOwnedRexWorkspace(identity, binding.hostId);
  if (workspace.isErr() || workspace.value.server !== binding.rexServer) {
    return null;
  }
  const expectedInstanceId =
    binding.rexInstanceId ?? workspace.value.instanceId;
  const screen = inspectTerminalScreen(binding.rexServer, binding.rexBlockId, {
    authorizedBlockIds: new Set([binding.rexBlockId]),
    authorizedSessionId: workspace.value.sessionId,
    capabilities: discoverRexCapabilities(binding.rexServer),
    expectedInstanceId,
  });
  return screen.isOk() ? screen.value.text : null;
};

const attachOptionalDiagnostics = (
  identity: IdentityStore,
  snapshot: EventWaitTargetSnapshot,
  options: { includeScreen?: boolean; includeTranscript?: boolean }
): EventWaitTargetSnapshot => {
  let transcriptText: string | null | undefined;
  let screenText: string | null | undefined;

  if (options.includeTranscript === true) {
    const path = latestTranscriptPath(identity, snapshot.conversationId);
    if (path === null) {
      transcriptText = null;
    } else {
      const turn = readBoundedLastAssistantTurn(path);
      transcriptText = turn.isOk() ? turn.value.text : null;
    }
  }

  if (options.includeScreen === true && snapshot.blockId !== null) {
    screenText = readVerifiedManagedScreen(identity, snapshot.conversationId);
  }

  return {
    ...snapshot,
    ...(transcriptText === undefined ? {} : { transcriptText }),
    ...(screenText === undefined ? {} : { screenText }),
  };
};

const waitForGlobalLifecycleResult = async (
  identity: IdentityStore,
  obs: ObservationStore,
  request: EventWaitRequest,
  pollMs: number,
  timeoutMs: number
): Promise<Trails.Result<EventWaitResult, Trails.TrailsError>> => {
  const waited = await waitForLifecycleEvents(
    identity,
    obs,
    {
      afterEventId: request.afterEventId,
      hostId: request.hostId,
      limit: request.limit,
      pollIntervalMs: pollMs,
      timeoutMs,
    },
    (hostId) => importTodaysHooksForWait(obs, hostId, request.hookStateDir)
  );
  if (waited.isErr()) {
    return waited;
  }
  const { elapsedMs, events, nextEventId } = waited.value;
  const matched = events.length > 0;
  const latestEvent = events.at(-1);
  return Trails.Result.ok({
    children: [],
    elapsedMs,
    events,
    matched,
    mode: 'lifecycle',
    nextEventId,
    target: {
      blockId: latestEvent?.blockId ?? null,
      completionSeq: latestEvent?.completionSeq ?? 0,
      conversationId: latestEvent?.conversationId ?? '',
      lastSeenCompletionSeq: latestEvent?.completionSeq ?? 0,
      matched,
      sessionId: null,
      state: 'unknown',
    },
    timedOut: !matched,
    until: [...request.until],
  });
};

/**
 * Waits up to a bounded check-in timeout for an agent (or its owned children
 * when `children` is `'all'` or `'any'`) to reach one of the requested exact
 * lifecycle states, leaving the worker untouched with its handle and current
 * state on timeout.
 */
export const waitForAgentLifecycle = async (
  identity: IdentityStore,
  request: EventWaitRequest,
  observations?: ObservationStore
): Promise<Trails.Result<EventWaitResult, Trails.TrailsError>> => {
  const obs = observations ?? new ObservationStore(identity);
  const timeoutMs = Math.max(
    10,
    Math.min(300_000, request.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
  );
  const pollMs = Math.max(
    10,
    Math.min(5000, request.pollIntervalMs ?? DEFAULT_WAIT_POLL_MS)
  );

  if (request.agentId === undefined) {
    return await waitForGlobalLifecycleResult(
      identity,
      obs,
      request,
      pollMs,
      timeoutMs
    );
  }

  if (request.until.length === 0) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'At least one target state in until is required'
      )
    );
  }
  const { agentId } = request;
  const conv = identity.getConversation(agentId);
  if (conv.isErr()) {
    return conv;
  }

  const untilSet = new Set<EventWaitTargetState>(request.until);
  let mode: EventWaitResult['mode'] = 'single';
  if (request.children === 'all') {
    mode = 'children_all';
  } else if (request.children === 'any') {
    mode = 'children_any';
  }

  const startedAtMs = Date.now();
  const deadline = startedAtMs + timeoutMs;

  const evaluateOnce = (): {
    children: EventWaitTargetSnapshot[];
    matched: boolean;
    target: EventWaitTargetSnapshot;
  } => {
    importTodaysHooksForWait(obs, conv.value.hostId, request.hookStateDir);
    const target = snapshotConversation(
      identity,
      obs,
      agentId,
      untilSet,
      request.afterCompletionSeq
    );
    const ownedChildren = listChildWorkers(identity, agentId);
    const children = ownedChildren.map((child) =>
      snapshotConversation(
        identity,
        obs,
        child.childConversationId,
        untilSet,
        request.afterCompletionSeq
      )
    );

    let matched = false;
    if (mode === 'single') {
      ({ matched } = target);
    } else if (mode === 'children_all') {
      matched = children.length > 0 && children.every((item) => item.matched);
    } else {
      matched = children.some((item) => item.matched);
    }
    return { children, matched, target };
  };

  let latest = evaluateOnce();
  while (!latest.matched && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await setTimeout(Math.min(pollMs, remaining));
    latest = evaluateOnce();
  }

  const diagOptions = {
    includeScreen: request.includeScreen,
    includeTranscript: request.includeTranscript,
  };
  const enrichedTarget = attachOptionalDiagnostics(
    identity,
    latest.target,
    diagOptions
  );
  const enrichedChildren = latest.children.map((child) =>
    attachOptionalDiagnostics(identity, child, diagOptions)
  );

  return Trails.Result.ok({
    children: enrichedChildren,
    elapsedMs: Math.max(0, Date.now() - startedAtMs),
    matched: latest.matched,
    mode,
    target: enrichedTarget,
    timedOut: !latest.matched,
    until: [...request.until],
  });
};
