import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { InspectionReader } from '../inspection/reader.js';
import type { AgentReadModel } from '../inspection/schemas.js';
import { createRexActivityClient } from '../runtime/rex-activity-client.js';
import type { rexActivityRow } from '../runtime/rex-activity.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import type { OwnedWorkspace } from '../runtime/rex-workspace.js';
import { openIdentityStore } from '../store/identity/store.js';
import type { IdentityStore } from '../store/identity/store.js';
import { createInboxStore } from '../store/inbox/store.js';
import type { InboxStore } from '../store/inbox/store.js';
import { ObservationStore } from '../store/observations/store.js';
import type {
  ObservationEvent,
  ObservationProjection,
} from '../store/observations/types.js';
import { createAttentionQueueStore } from './attention-queue.js';
import type {
  AttentionQueueItem,
  AttentionQueueResolution,
  AttentionQueueStore,
  ResolveAttentionItemInput,
  ResolveAttentionOutcome,
} from './attention-queue.js';
import type {
  DashboardAgentInput,
  DashboardAgentStatus,
  DashboardLogEntry,
} from './dashboard-state.js';
import type { Osc7501AttentionKind } from './osc.js';
import type { z } from 'zod';

type RexActivityRow = z.infer<typeof rexActivityRow>;

interface InboxSnippetRow {
  body: string;
  created_at: string;
  recipient_actor_id: string;
  sender_actor_id: string;
}

export type DashboardSnapshotResult = Readonly<{
  agents: readonly DashboardAgentInput[];
  attentionItems?: readonly AttentionQueueItem[];
  refreshedAt: string;
  warning: string | null;
  workspace: OwnedWorkspace | null;
}>;

export type DashboardDataSourceOptions = Readonly<{
  dbPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  maxAgents?: number;
  maxLogsPerAgent?: number;
  maxMessagesPerAgent?: number;
  operatorActorId?: string;
  server?: string;
  stationId?: string;
}>;

const DEFAULT_MAX_AGENTS = 64;
const DEFAULT_MAX_LOGS = 30;
const DEFAULT_MAX_MESSAGES = 20;

export const resolveDispatchDbPath = (
  explicitPath: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env
): string => {
  if (explicitPath !== undefined && explicitPath.length > 0) {
    return explicitPath;
  }
  const envDb = env.DISPATCH_NEXT_DB;
  if (envDb !== undefined && envDb.length > 0 && isAbsolute(envDb)) {
    return envDb;
  }
  const xdg = env.XDG_STATE_HOME;
  if (xdg !== undefined && xdg.trim().length > 0 && isAbsolute(xdg)) {
    return join(xdg, 'dispatch-next', 'dispatch.db');
  }
  const home =
    env.HOME !== undefined && env.HOME.trim().length > 0 && isAbsolute(env.HOME)
      ? env.HOME
      : homedir();
  return join(home, '.local', 'state', 'dispatch-next', 'dispatch.db');
};

const deriveAttentionKind = (
  notificationType: string | null
): Osc7501AttentionKind | null => {
  const rawKind = notificationType?.toLowerCase() ?? '';
  if (rawKind.includes('perm')) {
    return 'permission';
  }
  if (rawKind.includes('auth')) {
    return 'auth';
  }
  if (
    rawKind.includes('quest') ||
    rawKind.includes('input') ||
    rawKind.includes('elicit')
  ) {
    return 'question';
  }
  return null;
};

const projectionToStatus = (
  projection: ObservationProjection | null
): Readonly<{
  attention: Osc7501AttentionKind | null;
  state: DashboardAgentStatus;
}> => {
  if (projection === null) {
    return { attention: null, state: 'idle' };
  }
  if (projection.health === 'degraded') {
    return { attention: null, state: 'error' };
  }
  switch (projection.completion.state) {
    case 'blocked': {
      return {
        attention: deriveAttentionKind(projection.attention.notificationType),
        state: 'blocked',
      };
    }
    case 'working': {
      return { attention: null, state: 'working' };
    }
    case 'done': {
      return { attention: null, state: 'done' };
    }
    case 'interrupted': {
      return { attention: null, state: 'error' };
    }
    case 'exited': {
      return { attention: null, state: 'exited' };
    }
    case 'idle': {
      return { attention: null, state: 'idle' };
    }
    case 'unknown': {
      return {
        attention: null,
        state: projection.presence.state === 'absent' ? 'exited' : 'idle',
      };
    }
    default: {
      return { attention: null, state: 'idle' };
    }
  }
};

const summarizeEvent = (event: ObservationEvent): string => {
  const detailParts: string[] = [];
  for (const [key, value] of Object.entries(event.metadata)) {
    if (
      key === 'message' ||
      key === 'summary' ||
      key === 'tool_name' ||
      key === 'notification_type' ||
      key === 'reason' ||
      key === 'path' ||
      key === 'cwd'
    ) {
      detailParts.push(`${key}=${String(value)}`);
    }
  }
  return detailParts.length > 0
    ? `${event.eventName} (${detailParts.join(', ')})`
    : event.eventName;
};

const readInboxSnippets = (
  database: Database,
  conversationId: string,
  limit: number
): InboxSnippetRow[] => {
  const tableExists = database
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'inbox_messages'"
    )
    .get();
  if (tableExists === null) {
    return [];
  }
  return database
    .query<InboxSnippetRow, [string, string, number]>(
      `SELECT sender_actor_id, recipient_actor_id, body, created_at
       FROM inbox_messages
       WHERE sender_actor_id = ? OR recipient_actor_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    )
    .all(conversationId, conversationId, limit)
    .toReversed();
};

const resolveStationWorkspace = (
  identity: IdentityStore,
  explicitStationId: string | undefined
): OwnedWorkspace | null => {
  if (explicitStationId !== undefined) {
    const owned = getOwnedRexWorkspace(identity, explicitStationId);
    return owned.isOk() ? owned.value : null;
  }
  const database = identity.databaseConnection();
  const tableExists = database
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_workspaces'"
    )
    .get();
  if (tableExists === null) {
    return null;
  }
  const row = database
    .query<{ station_id: string }, []>(
      'SELECT station_id FROM managed_rex_workspaces WHERE session_id IS NOT NULL LIMIT 1'
    )
    .get();
  if (row === null) {
    return null;
  }
  const owned = getOwnedRexWorkspace(identity, row.station_id);
  return owned.isOk() ? owned.value : null;
};

const shortLabel = (agent: AgentReadModel): string => {
  const nativeId = agent.nativeKeys[0]?.nativeConversationId;
  const suffix =
    nativeId === undefined ? agent.id.slice(-8) : nativeId.slice(0, 8);
  return `${agent.provider}-${suffix}`;
};

const collectLogsForAgent = (
  reader: InspectionReader,
  database: Database,
  conversationId: string,
  maxLogs: number,
  maxMessages: number
): Readonly<{ logs: DashboardLogEntry[]; messageTexts: string[] }> => {
  const logs: DashboardLogEntry[] = [];
  const messageTexts: string[] = [];

  const events = reader.listLatestEvents({ conversationId, limit: maxLogs });
  if (events.isOk()) {
    for (const event of events.value.events) {
      logs.push({
        kind: 'event',
        summary: summarizeEvent(event),
        timestamp: event.capturedAt,
      });
    }
  }

  const messages = readInboxSnippets(database, conversationId, maxMessages);
  for (const message of messages) {
    const direction =
      message.sender_actor_id === conversationId ? 'sent' : 'recv';
    messageTexts.push(message.body);
    logs.push({
      kind: 'message',
      summary: `[${direction}] ${message.body.replaceAll(/\s+/g, ' ').trim()}`,
      timestamp: message.created_at,
    });
  }

  logs.sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  return {
    logs: logs.slice(-maxLogs),
    messageTexts,
  };
};

const resolveAgentBindingFields = (
  model: AgentReadModel,
  workspace: OwnedWorkspace | null,
  liveRow: RexActivityRow | null
) => {
  const binding = model.runtimeBinding;
  const origin =
    binding?.authority === 'manage'
      ? ('managed' as const)
      : ('observed' as const);
  const sessionId =
    binding?.rexSessionId ??
    (workspace !== null && model.stationId === workspace.stationId
      ? workspace.sessionId
      : null);
  const fallbackUpdated =
    model.observation?.freshness.capturedAt ?? model.createdAt;
  const bindingGeneration = binding?.generation ?? null;
  if (liveRow === null) {
    return {
      bindingGeneration,
      blockId: binding?.rexBlockId ?? null,
      cwd: null,
      origin,
      progress: null,
      provider: model.provider,
      sessionId,
      updatedAt: fallbackUpdated,
      windowId: null,
    };
  }
  return {
    bindingGeneration,
    blockId: liveRow.blockId,
    cwd: liveRow.resume?.cwd ?? null,
    origin,
    progress: liveRow.progress,
    provider: liveRow.provider,
    sessionId,
    updatedAt: liveRow.reportedAt ?? fallbackUpdated,
    windowId: liveRow.windowId,
  };
};

const isResolutionAtOrAfter = (
  resolvedAt: string,
  observedAt: string | null
): boolean => {
  if (observedAt === null) {
    return true;
  }
  const resolvedMs = Date.parse(resolvedAt);
  const observedMs = Date.parse(observedAt);
  if (Number.isFinite(resolvedMs) && Number.isFinite(observedMs)) {
    return resolvedMs >= observedMs;
  }
  return resolvedAt >= observedAt;
};

const applyResolvedAttentionOverride = (
  agentId: string,
  state: DashboardAgentStatus,
  attention: Osc7501AttentionKind | null,
  updatedAt: string | null,
  pendingBlockingAgents: ReadonlySet<string>,
  latestResolutions: ReadonlyMap<string, AttentionQueueResolution>
): Readonly<{
  attention: Osc7501AttentionKind | null;
  state: DashboardAgentStatus;
}> => {
  if (pendingBlockingAgents.has(agentId)) {
    return { attention, state };
  }
  const resolution = latestResolutions.get(agentId);
  if (
    resolution === undefined ||
    !isResolutionAtOrAfter(resolution.resolvedAt, updatedAt)
  ) {
    return { attention, state };
  }
  if (
    state === 'blocked' &&
    (resolution.resolutionType === 'approved' ||
      resolution.resolutionType === 'answered')
  ) {
    return { attention: null, state: 'working' };
  }
  if (
    resolution.resolutionType === 'completion_confirmed' &&
    (state === 'done' || state === 'blocked')
  ) {
    return { attention: null, state: 'idle' };
  }
  return { attention, state };
};

export interface DashboardDataSource {
  attentionQueue: () => AttentionQueueStore | null;
  close: () => void;
  listAttentionItems: () => readonly AttentionQueueItem[];
  loadSnapshot: () => DashboardSnapshotResult;
<<<<<<< HEAD
  markConversationSeen: (conversationId: string) => void;
=======
  resolveAttention: (
    input: ResolveAttentionItemInput
  ) => ResolveAttentionOutcome;
>>>>>>> ae0dc5b (feat(tui): add one-hotkey Attention Queue triage with digest-pinned approvals and completion confirmation)
}

/**
 * Loads live managed + observed agents from Dispatch SQLite stores and (when
 * available) live Rex workspace OSC 7501 activity, preserving monotonic
 * `completionSeq` counters across polls.
 */
export const createDashboardDataSource = (
  options: DashboardDataSourceOptions = {}
): DashboardDataSource => {
  const dbPath = resolveDispatchDbPath(options.dbPath, options.env);
  const maxAgents = options.maxAgents ?? DEFAULT_MAX_AGENTS;
  const maxLogs = options.maxLogsPerAgent ?? DEFAULT_MAX_LOGS;
  const maxMessages = options.maxMessagesPerAgent ?? DEFAULT_MAX_MESSAGES;

  let identity: IdentityStore | null = null;
  let inboxStore: InboxStore | null = null;
  let attentionQueue: AttentionQueueStore | null = null;
  let observations: ObservationStore | null = null;
  let reader: InspectionReader | null = null;

  const liveCompletionSeq = new Map<string, number>();
  const lastLiveState = new Map<string, DashboardAgentStatus>();

  const ensureStore = (): boolean => {
    if (identity !== null) {
      return true;
    }
    if (dbPath !== ':memory:' && !existsSync(dbPath)) {
      return false;
    }
    const opened = openIdentityStore(dbPath);
    if (opened.isErr()) {
      return false;
    }
    identity = opened.value;
    const inbox = createInboxStore(identity);
    inboxStore = inbox.isOk() ? inbox.value : null;
    attentionQueue = createAttentionQueueStore(identity, {
      inboxStore: inboxStore ?? undefined,
      operatorActorId: options.operatorActorId,
    });
    observations = new ObservationStore(identity);
    reader = new InspectionReader(identity, observations);
    return true;
  };

  const trackCompletionSeq = (
    agentId: string,
    state: DashboardAgentStatus,
    storeSequence: number | null
  ): number => {
    const previousState = lastLiveState.get(agentId);
    let currentSeq = liveCompletionSeq.get(agentId) ?? 0;
    if (state === 'done') {
      if (storeSequence !== null && storeSequence > currentSeq) {
        currentSeq = storeSequence;
      } else if (previousState !== 'done' || currentSeq === 0) {
        currentSeq += 1;
      }
      liveCompletionSeq.set(agentId, currentSeq);
    }
    lastLiveState.set(agentId, state);
    return currentSeq;
  };

  const collectLiveActivity = (
    workspace: OwnedWorkspace | null,
    warnings: string[]
  ): Map<string, RexActivityRow> => {
    const liveByBlockId = new Map<string, RexActivityRow>();
    if (
      workspace === null ||
      (options.server !== undefined && workspace.server !== options.server)
    ) {
      return liveByBlockId;
    }
    try {
      const snapshot = createRexActivityClient(workspace).activity();
      if (snapshot === null) {
        return liveByBlockId;
      }
      for (const row of snapshot.agents) {
        liveByBlockId.set(row.blockId, row);
      }
      if (snapshot.partial) {
        warnings.push('Partial Rex activity snapshot');
      }
    } catch {
      warnings.push('Rex workspace activity unavailable');
    }
    return liveByBlockId;
  };

  const buildStoreAgent = (
    model: AgentReadModel,
    database: Database,
    activeReader: InspectionReader,
    workspace: OwnedWorkspace | null,
    liveRow: RexActivityRow | null,
    pendingBlockingAgents: ReadonlySet<string>,
    latestResolutions: ReadonlyMap<string, AttentionQueueResolution>
  ): DashboardAgentInput => {
    const derivedStatus = projectionToStatus(model.observation);
    const rawState: DashboardAgentStatus =
      liveRow === null ? derivedStatus.state : liveRow.state;
    const rawAttention: Osc7501AttentionKind | null =
      liveRow === null ? derivedStatus.attention : liveRow.attention;
    const fields = resolveAgentBindingFields(model, workspace, liveRow);
    const reconciled = applyResolvedAttentionOverride(
      model.id,
      rawState,
      rawAttention,
      fields.updatedAt,
      pendingBlockingAgents,
      latestResolutions
    );
    let completionSeq: number;
    let persistedSeenCompletionSeq = 0;
    if (model.observation === null) {
      completionSeq = trackCompletionSeq(model.id, reconciled.state, null);
    } else {
      const canonicalSeq = model.observation.completion.completionSeq;
      persistedSeenCompletionSeq =
        model.observation.completion.lastSeenCompletionSeq;
      if (
        reconciled.state === 'done' &&
        liveRow !== null &&
        canonicalSeq === 0
      ) {
        completionSeq = trackCompletionSeq(model.id, reconciled.state, null);
      } else {
        completionSeq = canonicalSeq;
        lastLiveState.set(model.id, reconciled.state);
      }
    }
    const { logs, messageTexts } = collectLogsForAgent(
      activeReader,
      database,
      model.id,
      maxLogs,
      maxMessages
    );
    return {
      ...fields,
      attention: reconciled.attention,
      completionSeq,
      id: model.id,
      label: shortLabel(model),
      logs,
      messageTexts,
      persistedSeenCompletionSeq,
      state: reconciled.state,
    };
  };

  const buildObservedRexAgent = (
    blockId: string,
    row: RexActivityRow,
    workspace: OwnedWorkspace | null,
    pendingBlockingAgents: ReadonlySet<string>,
    latestResolutions: ReadonlyMap<string, AttentionQueueResolution>
  ): DashboardAgentInput => {
    const syntheticId = `rex-${blockId.replace(/^block:/, '')}`;
    const reconciled = applyResolvedAttentionOverride(
      syntheticId,
      row.state,
      row.attention,
      row.reportedAt,
      pendingBlockingAgents,
      latestResolutions
    );
    const completionSeq = trackCompletionSeq(
      syntheticId,
      reconciled.state,
      null
    );
    const childLogs: DashboardLogEntry[] = row.children.map((child) => ({
      kind: 'event',
      summary: `child ${child.id}: ${child.state}${child.attention === null ? '' : ` (${child.attention})`}`,
      timestamp: child.reportedAt,
    }));
    return {
      attention: reconciled.attention,
      bindingGeneration: null,
      blockId: row.blockId,
      completionSeq,
      cwd: row.resume?.cwd ?? null,
      id: syntheticId,
      label: `${row.provider}@${blockId.replace(/^block:/, '').slice(0, 8)}`,
      logs: childLogs,
      messageTexts: [],
      origin: 'observed',
      progress: row.progress,
      provider: row.provider,
      sessionId: workspace?.sessionId ?? null,
      state: reconciled.state,
      updatedAt: row.reportedAt,
      windowId: row.windowId,
    };
  };

  return {
    attentionQueue: () => {
      ensureStore();
      return attentionQueue;
    },
    close: () => {
      identity?.close();
      identity = null;
      inboxStore = null;
      attentionQueue = null;
      observations = null;
      reader = null;
    },
    listAttentionItems: () => {
      if (!ensureStore() || attentionQueue === null) {
        return [];
      }
      return attentionQueue.listPending();
    },
    loadSnapshot: (): DashboardSnapshotResult => {
      const refreshedAt = new Date().toISOString();
      const warnings: string[] = [];
      let workspace: OwnedWorkspace | null = null;
      const agents: DashboardAgentInput[] = [];
      let attentionItems: AttentionQueueItem[] = [];
      let latestResolutions = new Map<string, AttentionQueueResolution>();

      if (!ensureStore()) {
        warnings.push(`Store unavailable at ${dbPath}`);
      } else if (identity !== null && reader !== null) {
        workspace = resolveStationWorkspace(identity, options.stationId);
        if (attentionQueue !== null) {
          attentionItems = attentionQueue.listPending();
          latestResolutions = attentionQueue.latestResolutionByAgent();
        }
      }

      const pendingBlockingAgents = new Set<string>();
      for (const item of attentionItems) {
        if (item.kind === 'approval' || item.kind === 'question') {
          pendingBlockingAgents.add(item.agentId);
        }
      }

      const liveByBlockId = collectLiveActivity(workspace, warnings);
      const matchedBlockIds = new Set<string>();

      if (identity !== null && reader !== null) {
        const listed = reader.listDashboardAgents({
          limit: maxAgents,
          stationId: options.stationId,
        });
        if (listed.isOk()) {
          const database = identity.databaseConnection();
          for (const model of listed.value) {
            const boundBlockId = model.runtimeBinding?.rexBlockId ?? null;
            const matchesWorkspace =
              workspace !== null &&
              (model.stationId === workspace.stationId ||
                model.runtimeBinding?.rexSessionId === workspace.sessionId);
            const liveRow =
              boundBlockId === null || !matchesWorkspace
                ? null
                : (liveByBlockId.get(boundBlockId) ?? null);
            if (liveRow !== null) {
              matchedBlockIds.add(liveRow.blockId);
            }
            agents.push(
              buildStoreAgent(
                model,
                database,
                reader,
                workspace,
                liveRow,
                pendingBlockingAgents,
                latestResolutions
              )
            );
          }
        } else {
          warnings.push(listed.error.message);
        }
      }

      for (const [blockId, row] of liveByBlockId.entries()) {
        if (!matchedBlockIds.has(blockId)) {
          agents.push(
            buildObservedRexAgent(
              blockId,
              row,
              workspace,
              pendingBlockingAgents,
              latestResolutions
            )
          );
        }
      }

      return {
        agents,
        attentionItems,
        refreshedAt,
        warning: warnings.length > 0 ? warnings.join(' · ') : null,
        workspace,
      };
    },
<<<<<<< HEAD
    markConversationSeen: (conversationId: string) => {
      if (observations === null) {
        return;
      }
      observations.markConversationSeen(conversationId);
=======
    resolveAttention: (input) => {
      if (!ensureStore() || attentionQueue === null) {
        return {
          item: null,
          message: `Store unavailable at ${dbPath}`,
          ok: false,
          reason: 'not_found',
        };
      }
      return attentionQueue.resolve(input);
>>>>>>> ae0dc5b (feat(tui): add one-hotkey Attention Queue triage with digest-pinned approvals and completion confirmation)
    },
  };
};
