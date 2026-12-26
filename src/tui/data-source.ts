import { SQLiteError } from 'bun:sqlite';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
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
import { ObservationStore } from '../store/observations/store.js';
import type {
  ObservationEvent,
  ObservationProjection,
} from '../store/observations/types.js';
import {
  createAttentionQueueStore,
  ensureHostOperatorActor,
} from './attention-queue.js';
import type {
  AttentionItemKind,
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
  hostId?: string;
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

const resolveHostWorkspace = (
  identity: IdentityStore,
  explicitHostId: string | undefined
): OwnedWorkspace | null => {
  if (explicitHostId !== undefined) {
    const owned = getOwnedRexWorkspace(identity, explicitHostId);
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
    .query<{ host_id: string }, []>(
      'SELECT host_id FROM managed_rex_workspaces WHERE session_id IS NOT NULL LIMIT 1'
    )
    .get();
  if (row === null) {
    return null;
  }
  const owned = getOwnedRexWorkspace(identity, row.host_id);
  return owned.isOk() ? owned.value : null;
};

const LABEL_HOST_CHARACTERS = 20;

const shortLabel = (agent: AgentReadModel): string => {
  const [named] = agent.addresses;
  if (named !== undefined) {
    // The roster cuts the end of a label, where the alias is.
    const host = [...agent.hostName];
    return host.length > LABEL_HOST_CHARACTERS
      ? named.address.replace(
          agent.hostName,
          () => `${host.slice(0, LABEL_HOST_CHARACTERS - 1).join('')}…`
        )
      : named.address;
  }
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

type AgentStatus = Readonly<{
  attention: Osc7501AttentionKind | null;
  state: DashboardAgentStatus;
}>;

/**
 * The status to show for an enrolled agent: what its pane reports, or what its
 * hooks recorded when there is no pane or the pane reports nothing. A running
 * pane that reports nothing stays unknown when the hook record is missing,
 * stale or degraded, because such a record says nothing about the agent now.
 */
export const preferReportedStatus = (
  observation: ObservationProjection | null,
  pane: AgentStatus | null
): AgentStatus => {
  if (pane === null) {
    return projectionToStatus(observation);
  }
  const recorded = observation?.completion.state ?? 'unknown';
  return pane.state === 'unknown' && recorded !== 'unknown'
    ? projectionToStatus(observation)
    : pane;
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
    (workspace !== null && model.hostId === workspace.hostId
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
  markConversationSeen: (conversationId: string) => void;
  resolveAttention: (
    input: ResolveAttentionItemInput
  ) => ResolveAttentionOutcome;
}

const readStructuredString = (
  metadata: Readonly<Record<string, unknown>>,
  keys: readonly string[]
): string | null => {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
};

const readStructuredChoices = (
  metadata: Readonly<Record<string, unknown>>
): string[] => {
  const raw = metadata.choices ?? metadata.options;
  if (!Array.isArray(raw)) {
    return [];
  }
  const choices: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      choices.push(entry.trim());
    } else if (
      typeof entry === 'object' &&
      entry !== null &&
      'label' in entry &&
      typeof (entry as { label: unknown }).label === 'string'
    ) {
      const trimmed = (entry as { label: string }).label.trim();
      if (trimmed.length > 0) {
        choices.push(trimmed);
      }
    }
  }
  return choices;
};

const formatToolInputText = (rawToolInput: unknown): string | null => {
  if (typeof rawToolInput === 'string') {
    const trimmed = rawToolInput.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (rawToolInput === undefined || rawToolInput === null) {
    return null;
  }
  return JSON.stringify(rawToolInput);
};

const buildAttentionSummary = (
  toolName: string | null,
  command: string | null,
  message: string | null,
  concreteScope: string
): string => {
  if (toolName !== null && command !== null) {
    return `${toolName}: ${command}`;
  }
  if (message !== null) {
    return message;
  }
  return toolName === null ? concreteScope : `${toolName}: ${concreteScope}`;
};

const buildAttentionContextLines = (input: {
  command: string | null;
  cwd: string | null;
  message: string | null;
  summary: string;
  toolInputText: string | null;
  toolName: string | null;
}): string => {
  const parts: string[] = [];
  if (input.toolName !== null) {
    parts.push(`Tool: ${input.toolName}`);
  }
  if (input.command !== null) {
    parts.push(`Command: ${input.command}`);
  }
  if (input.toolInputText !== null && input.toolInputText !== input.command) {
    parts.push(`Input: ${input.toolInputText}`);
  }
  if (input.message !== null && input.message !== input.summary) {
    parts.push(`Message: ${input.message}`);
  }
  if (input.cwd !== null) {
    parts.push(`Directory: ${input.cwd}`);
  }
  return parts.join('\n') || input.summary;
};

const extractStructuredAttentionFromEvent = (
  event: ObservationEvent
): Readonly<{
  choices: string[];
  context: string;
  kind: AttentionItemKind;
  summary: string;
}> | null => {
  const { metadata } = event;
  const notificationType = readStructuredString(metadata, [
    'notification_type',
  ])?.toLowerCase();
  const isPermissionEvent =
    event.eventName === 'PermissionRequest' ||
    notificationType === 'permission_prompt' ||
    notificationType === 'auth_prompt';
  const isQuestionEvent = notificationType === 'elicitation_dialog';
  if (!isPermissionEvent && !isQuestionEvent) {
    return null;
  }

  const command = readStructuredString(metadata, ['command']);
  const toolName = readStructuredString(metadata, ['tool_name', 'tool']);
  const message = readStructuredString(metadata, [
    'message',
    'prompt',
    'question',
    'summary',
  ]);
  const toolInputText = formatToolInputText(metadata.tool_input);
  const concreteScope = command ?? toolInputText ?? message;
  if (concreteScope === null) {
    return null;
  }

  const summary = buildAttentionSummary(
    toolName,
    command,
    message,
    concreteScope
  );
  const context = buildAttentionContextLines({
    command,
    cwd: readStructuredString(metadata, ['cwd']),
    message,
    summary,
    toolInputText,
    toolName,
  });

  return {
    choices: readStructuredChoices(metadata),
    context,
    kind: isQuestionEvent ? 'question' : 'approval',
    summary,
  };
};

const ATTENTION_REQUEST_PREFIX = '[attention:request]';

const parseStructuredAttentionMessage = (
  body: string
): Readonly<{
  choices: string[];
  context: string;
  impact: number;
  kind: AttentionItemKind;
  summary: string;
}> | null => {
  const trimmed = body.trim();
  if (!trimmed.startsWith(ATTENTION_REQUEST_PREFIX)) {
    return null;
  }
  const rawJson = trimmed.slice(ATTENTION_REQUEST_PREFIX.length).trim();
  if (!rawJson.startsWith('{')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const { kind } = record;
    if (kind !== 'approval' && kind !== 'question' && kind !== 'completion') {
      return null;
    }
    const summary =
      typeof record.summary === 'string' ? record.summary.trim() : '';
    if (summary.length === 0) {
      return null;
    }
    const context =
      typeof record.context === 'string' ? record.context.trim() : '';
    const defaultImpact = kind === 'approval' ? 2 : 1;
    const impact =
      typeof record.impact === 'number' && Number.isFinite(record.impact)
        ? record.impact
        : defaultImpact;
    return {
      choices: readStructuredChoices(record),
      context,
      impact,
      kind,
      summary,
    };
  } catch {
    return null;
  }
};

/** A locked database affects every row, so it ends the poll instead of one item. */
const isDatabaseBusy = (error: unknown): boolean =>
  error instanceof SQLiteError && (error.code ?? '').startsWith('SQLITE_BUSY');

/** Lists new structured requests and returns how many could not be stored. */
const syncStructuredInboxAttention = (
  database: Database,
  attentionQueue: AttentionQueueStore,
  models: readonly AgentReadModel[]
): number => {
  let failed = 0;
  const tableExists = database
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'inbox_messages'"
    )
    .get();
  if (tableExists === null) {
    return failed;
  }
  const modelById = new Map<string, AgentReadModel>();
  for (const model of models) {
    modelById.set(model.id, model);
  }
  const rows = database
    .query<
      {
        body: string;
        created_at: string;
        id: string;
        sender_actor_id: string;
        host_id: string;
      },
      []
    >(
      `SELECT id, host_id, sender_actor_id, body, created_at
       FROM inbox_messages
       WHERE body LIKE '[attention:request]%'
       ORDER BY created_at DESC, id DESC
       LIMIT 100`
    )
    .all();
  for (const row of rows) {
    const model = modelById.get(row.sender_actor_id);
    if (model === undefined) {
      continue;
    }
    const parsed = parseStructuredAttentionMessage(row.body);
    if (parsed === null) {
      continue;
    }
    const deterministicId = `att_msg_${createHash('sha256')
      .update(row.id, 'utf-8')
      .digest('hex')
      .slice(0, 12)}`;
    if (attentionQueue.getItem(deterministicId) !== null) {
      continue;
    }
    const activeBinding =
      model.runtimeBinding !== null && model.runtimeBinding.endedAt === null
        ? model.runtimeBinding
        : null;
    try {
      attentionQueue.enqueue({
        agentId: model.id,
        agentLabel: shortLabel(model),
        blockId: activeBinding?.rexBlockId ?? null,
        choices: parsed.choices,
        context: parsed.context,
        createdAt: row.created_at,
        hostId: row.host_id,
        id: deterministicId,
        impact: parsed.impact,
        kind: parsed.kind,
        provider: model.provider,
        requiresDigestPin: parsed.kind === 'approval',
        sourceMessageId: row.id,
        summary: parsed.summary,
        targetGeneration: activeBinding?.generation ?? null,
      });
    } catch (error) {
      if (isDatabaseBusy(error)) {
        throw error;
      }
      failed += 1;
    }
  }
  return failed;
};

const syncStructuredObservationAttention = (
  reader: InspectionReader,
  attentionQueue: AttentionQueueStore,
  models: readonly AgentReadModel[]
): void => {
  for (const model of models) {
    if (model.observation?.completion.state !== 'blocked') {
      continue;
    }
    const latest = reader.listLatestEvents({
      conversationId: model.id,
      limit: 8,
    });
    if (latest.isErr()) {
      continue;
    }
    const candidate = [...latest.value.events]
      .toReversed()
      .find((event) => extractStructuredAttentionFromEvent(event) !== null);
    if (candidate === undefined) {
      continue;
    }
    const extracted = extractStructuredAttentionFromEvent(candidate);
    if (extracted === null) {
      continue;
    }
    const deterministicId = `att_obs_${createHash('sha256')
      .update(`${model.id}:${String(candidate.sequence)}`, 'utf-8')
      .digest('hex')
      .slice(0, 12)}`;
    if (attentionQueue.getItem(deterministicId) !== null) {
      continue;
    }
    const activeBinding =
      model.runtimeBinding !== null && model.runtimeBinding.endedAt === null
        ? model.runtimeBinding
        : null;
    attentionQueue.enqueue({
      agentId: model.id,
      agentLabel: shortLabel(model),
      blockId: activeBinding?.rexBlockId ?? null,
      choices: extracted.choices,
      context: extracted.context,
      createdAt: candidate.capturedAt,
      hostId: model.hostId,
      id: deterministicId,
      impact: extracted.kind === 'approval' ? 2 : 1,
      kind: extracted.kind,
      provider: model.provider,
      requiresDigestPin: extracted.kind === 'approval',
      summary: extracted.summary,
      targetGeneration: activeBinding?.generation ?? null,
    });
  }
};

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
    const store = opened.value;
    try {
      const inbox = createInboxStore(store);
      if (inbox.isErr()) {
        // Without an inbox, a decision would be recorded but never sent.
        throw inbox.error;
      }
      const openedQueue = createAttentionQueueStore(store, {
        inboxStore: inbox.value,
        operatorActorId: options.operatorActorId,
      });
      const openedObservations = new ObservationStore(store);
      reader = new InspectionReader(store, openedObservations);
      observations = openedObservations;
      attentionQueue = openedQueue;
      identity = store;
    } catch (error) {
      // Keep nothing half-open, so the next poll opens the store again.
      store.close();
      throw error;
    }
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
    const { attention: rawAttention, state: rawState } = preferReportedStatus(
      model.observation,
      liveRow
    );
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

  const loadStoreInventory = (warnings: string[]) => {
    let workspace: OwnedWorkspace | null = null;
    let listedModels: AgentReadModel[] = [];
    let attentionItems: AttentionQueueItem[] = [];
    let latestResolutions = new Map<string, AttentionQueueResolution>();

    if (!ensureStore()) {
      warnings.push(`Store unavailable at ${dbPath}`);
      return { attentionItems, latestResolutions, listedModels, workspace };
    }
    if (identity === null || reader === null) {
      return { attentionItems, latestResolutions, listedModels, workspace };
    }
    workspace = resolveHostWorkspace(identity, options.hostId);
    const listed = reader.listDashboardAgents({
      hostId: options.hostId,
      limit: maxAgents,
    });
    if (listed.isOk()) {
      listedModels = listed.value;
      if (attentionQueue !== null) {
        const failed = syncStructuredInboxAttention(
          identity.databaseConnection(),
          attentionQueue,
          listedModels
        );
        if (failed > 0) {
          warnings.push(
            `${String(failed)} attention request${failed === 1 ? '' : 's'} could not be listed`
          );
        }
        syncStructuredObservationAttention(
          reader,
          attentionQueue,
          listedModels
        );
      }
    } else {
      warnings.push(listed.error.message);
    }
    if (attentionQueue !== null) {
      attentionItems = attentionQueue.listPending();
      latestResolutions = attentionQueue.latestResolutionByAgent();
    }
    return { attentionItems, latestResolutions, listedModels, workspace };
  };

  return {
    attentionQueue: () => {
      ensureStore();
      return attentionQueue;
    },
    close: () => {
      identity?.close();
      identity = null;
      attentionQueue = null;
      observations = null;
      reader = null;
    },
    listAttentionItems: () => {
      if (!ensureStore() || attentionQueue === null) {
        return [];
      }
      if (reader !== null) {
        const listed = reader.listDashboardAgents({
          hostId: options.hostId,
          limit: maxAgents,
        });
        if (listed.isOk()) {
          if (identity !== null) {
            syncStructuredInboxAttention(
              identity.databaseConnection(),
              attentionQueue,
              listed.value
            );
          }
          syncStructuredObservationAttention(
            reader,
            attentionQueue,
            listed.value
          );
        }
      }
      return attentionQueue.listPending();
    },
    loadSnapshot: (): DashboardSnapshotResult => {
      const refreshedAt = new Date().toISOString();
      const warnings: string[] = [];
      const { attentionItems, latestResolutions, listedModels, workspace } =
        loadStoreInventory(warnings);

      const pendingBlockingAgents = new Set<string>(
        attentionItems
          .filter(
            (item) => item.kind === 'approval' || item.kind === 'question'
          )
          .map((item) => item.agentId)
      );

      const liveByBlockId = collectLiveActivity(workspace, warnings);
      const matchedBlockIds = new Set<string>();
      const agents: DashboardAgentInput[] = [];

      if (identity !== null && reader !== null) {
        const database = identity.databaseConnection();
        for (const model of listedModels) {
          const boundBlockId = model.runtimeBinding?.rexBlockId ?? null;
          const matchesWorkspace =
            workspace !== null &&
            (model.hostId === workspace.hostId ||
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
    markConversationSeen: (conversationId: string) => {
      if (observations === null) {
        return;
      }
      observations.markConversationSeen(conversationId);
    },
    resolveAttention: (input) => {
      if (!ensureStore() || attentionQueue === null) {
        return {
          item: null,
          message: `Store unavailable at ${dbPath}`,
          ok: false,
          reason: 'not_found',
        };
      }
      let resolvedActorId = input.actorId ?? options.operatorActorId;
      if (resolvedActorId === undefined && identity !== null) {
        const item = attentionQueue.getItem(input.itemId);
        let hostId = item?.hostId ?? options.hostId ?? null;
        if (hostId === null && item !== null) {
          const conv = identity.getConversation(item.agentId);
          hostId = conv.isOk() ? conv.value.hostId : null;
        }
        if (hostId !== null) {
          resolvedActorId =
            ensureHostOperatorActor(identity, hostId) ?? undefined;
        }
      }
      return attentionQueue.resolve({
        ...input,
        actorId: resolvedActorId,
      });
    },
  };
};
