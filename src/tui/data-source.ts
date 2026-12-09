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
import { ObservationStore } from '../store/observations/store.js';
import type {
  ObservationEvent,
  ObservationProjection,
} from '../store/observations/types.js';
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
  if (liveRow === null) {
    return {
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

export interface DashboardDataSource {
  close: () => void;
  loadSnapshot: () => DashboardSnapshotResult;
  markConversationSeen: (conversationId: string) => void;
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
    liveRow: RexActivityRow | null
  ): DashboardAgentInput => {
    const derivedStatus = projectionToStatus(model.observation);
    const state: DashboardAgentStatus =
      liveRow === null ? derivedStatus.state : liveRow.state;
    const attention: Osc7501AttentionKind | null =
      liveRow === null ? derivedStatus.attention : liveRow.attention;
    let completionSeq: number;
    let persistedSeenCompletionSeq = 0;
    if (model.observation === null) {
      completionSeq = trackCompletionSeq(model.id, state, null);
    } else {
      const canonicalSeq = model.observation.completion.completionSeq;
      persistedSeenCompletionSeq =
        model.observation.completion.lastSeenCompletionSeq;
      if (state === 'done' && liveRow !== null && canonicalSeq === 0) {
        completionSeq = trackCompletionSeq(model.id, state, null);
      } else {
        completionSeq = canonicalSeq;
        lastLiveState.set(model.id, state);
      }
    }
    const { logs, messageTexts } = collectLogsForAgent(
      activeReader,
      database,
      model.id,
      maxLogs,
      maxMessages
    );
    const fields = resolveAgentBindingFields(model, workspace, liveRow);
    return {
      ...fields,
      attention,
      completionSeq,
      id: model.id,
      label: shortLabel(model),
      logs,
      messageTexts,
      persistedSeenCompletionSeq,
      state,
    };
  };

  const buildObservedRexAgent = (
    blockId: string,
    row: RexActivityRow,
    workspace: OwnedWorkspace | null
  ): DashboardAgentInput => {
    const syntheticId = `rex-${blockId.replace(/^block:/, '')}`;
    const completionSeq = trackCompletionSeq(syntheticId, row.state, null);
    const childLogs: DashboardLogEntry[] = row.children.map((child) => ({
      kind: 'event',
      summary: `child ${child.id}: ${child.state}${child.attention === null ? '' : ` (${child.attention})`}`,
      timestamp: child.reportedAt,
    }));
    return {
      attention: row.attention,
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
      state: row.state,
      updatedAt: row.reportedAt,
      windowId: row.windowId,
    };
  };

  return {
    close: () => {
      identity?.close();
      identity = null;
      observations = null;
      reader = null;
    },
    loadSnapshot: (): DashboardSnapshotResult => {
      const refreshedAt = new Date().toISOString();
      const warnings: string[] = [];
      let workspace: OwnedWorkspace | null = null;
      const agents: DashboardAgentInput[] = [];

      if (!ensureStore()) {
        warnings.push(`Store unavailable at ${dbPath}`);
      } else if (identity !== null && reader !== null) {
        workspace = resolveStationWorkspace(identity, options.stationId);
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
              buildStoreAgent(model, database, reader, workspace, liveRow)
            );
          }
        } else {
          warnings.push(listed.error.message);
        }
      }

      for (const [blockId, row] of liveByBlockId.entries()) {
        if (!matchedBlockIds.has(blockId)) {
          agents.push(buildObservedRexAgent(blockId, row, workspace));
        }
      }

      return {
        agents,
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
  };
};
