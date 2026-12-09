import type { Database } from 'bun:sqlite';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';

import { mapObservationToLifecycleKind } from '../daemon/worker-daemon.js';
import type { DispatchLifecycleEvent } from '../daemon/worker-daemon.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { Provider } from '../store/identity/types.js';
import { isBlockingNotificationType } from '../store/observations/records.js';
import type { ObservationStore } from '../store/observations/store.js';

export interface LifecycleCursor {
  readonly obsSeq: number;
  readonly replyId: number;
}

export interface LifecycleWaitRequest {
  readonly afterEventId?: string;
  readonly hostId?: string;
  readonly limit?: number;
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
}

export interface LifecycleWaitBatch {
  readonly elapsedMs: number;
  readonly events: readonly DispatchLifecycleEvent[];
  readonly nextEventId: string;
}

interface ObservationRow {
  captured_at: string;
  conversation_id: string | null;
  event_name: string;
  metadata_json: string;
  provider: Provider | null;
  sequence: number;
}

interface ReplyFactRow {
  actor_id: string;
  host_id: string | null;
  id: number;
  message_id: string;
  provider: Provider | null;
  recorded_at: string;
  related_message_id: string | null;
}

const DEFAULT_LIFECYCLE_LIMIT = 100;
const CURSOR_PAIR_PATTERN = /^obs:(\d+),reply:(\d+)$/;
const CURSOR_OBS_PATTERN = /^obs:(\d+)$/;
const CURSOR_REPLY_PATTERN = /^reply:(\d+)$/;
const CURSOR_INT_PATTERN = /^(\d+)$/;

export const formatLifecycleCursor = (cursor: LifecycleCursor): string =>
  `obs:${cursor.obsSeq},reply:${cursor.replyId}`;

export const parseLifecycleCursor = (
  raw: string
): Trails.Result<LifecycleCursor, Trails.ValidationError> => {
  const trimmed = raw.trim();
  const pairMatch = CURSOR_PAIR_PATTERN.exec(trimmed);
  if (pairMatch !== null) {
    return Trails.Result.ok({
      obsSeq: Number.parseInt(pairMatch[1] ?? '0', 10),
      replyId: Number.parseInt(pairMatch[2] ?? '0', 10),
    });
  }
  const obsMatch = CURSOR_OBS_PATTERN.exec(trimmed);
  if (obsMatch !== null) {
    return Trails.Result.ok({
      obsSeq: Number.parseInt(obsMatch[1] ?? '0', 10),
      replyId: 0,
    });
  }
  const replyMatch = CURSOR_REPLY_PATTERN.exec(trimmed);
  if (replyMatch !== null) {
    return Trails.Result.ok({
      obsSeq: 0,
      replyId: Number.parseInt(replyMatch[1] ?? '0', 10),
    });
  }
  const intMatch = CURSOR_INT_PATTERN.exec(trimmed);
  if (intMatch !== null) {
    return Trails.Result.ok({
      obsSeq: Number.parseInt(intMatch[1] ?? '0', 10),
      replyId: 0,
    });
  }
  return Trails.Result.err(
    new Trails.ValidationError(
      `Invalid afterEventId cursor "${raw}"; expected "obs:<n>,reply:<m>", "obs:<n>", or "reply:<m>"`
    )
  );
};

const hasTable = (database: Database, tableName: string): boolean => {
  const row = database
    .query<{ present: number }, [string]>(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1"
    )
    .get(tableName);
  return row !== null;
};

const parseDetailJson = (raw: string): Readonly<Record<string, unknown>> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
};

const readCurrentCursor = (database: Database): LifecycleCursor => {
  const obsSeq = hasTable(database, 'observation_events')
    ? (database
        .query<{ seq: number | null }, []>(
          'SELECT max(sequence) AS seq FROM observation_events'
        )
        .get()?.seq ?? 0)
    : 0;
  const replyId = hasTable(database, 'inbox_message_facts')
    ? (database
        .query<{ id: number | null }, []>(
          "SELECT max(id) AS id FROM inbox_message_facts WHERE fact_type = 'reply'"
        )
        .get()?.id ?? 0)
    : 0;
  return { obsSeq, replyId };
};

const resolveHookImportHostId = (
  database: Database,
  explicitHostId?: string
): string | null => {
  const configuredId =
    explicitHostId?.trim() || process.env.DISPATCH_HOST_ID?.trim();
  if (configuredId !== undefined && configuredId.length > 0) {
    const row = database
      .query<{ id: string }, [string]>(
        'SELECT id FROM hosts WHERE id = ? LIMIT 1'
      )
      .get(configuredId);
    return row?.id ?? null;
  }
  const configuredName =
    process.env.DISPATCH_HOST_NAME?.trim() ||
    process.env.DISPATCH_STATION_NAME?.trim();
  if (configuredName !== undefined && configuredName.length > 0) {
    const row = database
      .query<{ id: string }, [string]>(
        'SELECT id FROM hosts WHERE name_norm = ? LIMIT 1'
      )
      .get(configuredName.toLocaleLowerCase('en-US'));
    return row?.id ?? null;
  }
  const rows = database
    .query<{ id: string }, []>('SELECT id FROM hosts LIMIT 2')
    .all();
  return rows.length === 1 ? (rows[0]?.id ?? null) : null;
};

const readConversationHostId = (
  identity: IdentityStore,
  conversationId: string | null,
  fallbackHostId: string
): string => {
  if (conversationId === null) {
    return fallbackHostId;
  }
  const conv = identity.getConversation(conversationId);
  return conv.isOk() ? conv.value.hostId : fallbackHostId;
};

const readCurrentBlockId = (
  identity: IdentityStore,
  conversationId: string | null
): string | null => {
  if (conversationId === null) {
    return null;
  }
  const binding = identity.currentBinding(conversationId);
  if (
    binding.isErr() ||
    binding.value === null ||
    binding.value.endedAt !== null
  ) {
    return null;
  }
  return binding.value.rexBlockId;
};

const readCompletionSeq = (
  observations: ObservationStore,
  conversationId: string | null
): number | null => {
  if (conversationId === null) {
    return null;
  }
  const projection = observations.getProjection(conversationId);
  return projection.isOk() ? projection.value.completion.completionSeq : null;
};

const readObservationLifecycleBatch = (
  identity: IdentityStore,
  observations: ObservationStore,
  afterObsSeq: number,
  limit: number,
  fallbackHostId: string
): { events: DispatchLifecycleEvent[]; nextObsSeq: number } => {
  const database = identity.databaseConnection();
  if (!hasTable(database, 'observation_events')) {
    return { events: [], nextObsSeq: afterObsSeq };
  }
  const rows = database
    .query<ObservationRow, [number, number]>(
      `SELECT sequence, conversation_id, event_name, provider, captured_at, metadata_json
       FROM observation_events
       WHERE sequence > ? AND kind = 'native'
       ORDER BY sequence ASC
       LIMIT ?`
    )
    .all(afterObsSeq, limit);

  let nextObsSeq = afterObsSeq;
  const events: DispatchLifecycleEvent[] = [];

  for (const row of rows) {
    nextObsSeq = row.sequence;
    const detail = parseDetailJson(row.metadata_json);
    const kind = mapObservationToLifecycleKind(row.event_name);
    if (
      kind === null ||
      (kind === 'session.blocked' &&
        !isBlockingNotificationType(detail.notification_type))
    ) {
      continue;
    }
    events.push({
      blockId: readCurrentBlockId(identity, row.conversation_id),
      completionSeq: readCompletionSeq(observations, row.conversation_id),
      conversationId: row.conversation_id,
      correlationId:
        typeof detail.correlation_id === 'string'
          ? detail.correlation_id
          : null,
      detail: { ...detail, hookEventName: row.event_name },
      eventId: `obs:${row.sequence}`,
      hostId: readConversationHostId(
        identity,
        row.conversation_id,
        fallbackHostId
      ),
      kind,
      occurredAt: row.captured_at,
      provider: row.provider,
    });
  }

  return { events, nextObsSeq };
};

const readReplyLifecycleBatch = (
  identity: IdentityStore,
  afterReplyId: number,
  limit: number,
  fallbackHostId: string
): { events: DispatchLifecycleEvent[]; nextReplyId: number } => {
  if (limit <= 0) {
    return { events: [], nextReplyId: afterReplyId };
  }
  const database = identity.databaseConnection();
  if (!hasTable(database, 'inbox_message_facts')) {
    return { events: [], nextReplyId: afterReplyId };
  }
  const rows = database
    .query<ReplyFactRow, [number, number]>(
      `SELECT f.id, f.message_id, f.actor_id, f.related_message_id, f.recorded_at,
              c.host_id, c.provider
       FROM inbox_message_facts AS f
       LEFT JOIN conversations AS c ON c.id = f.actor_id
       WHERE f.fact_type = 'reply' AND f.id > ?
       ORDER BY f.id ASC
       LIMIT ?`
    )
    .all(afterReplyId, limit);

  let nextReplyId = afterReplyId;
  const events: DispatchLifecycleEvent[] = [];

  for (const row of rows) {
    nextReplyId = row.id;
    events.push({
      blockId: readCurrentBlockId(identity, row.actor_id),
      completionSeq: null,
      conversationId: row.actor_id,
      correlationId: row.message_id,
      detail: {
        messageId: row.message_id,
        replyMessageId: row.related_message_id,
      },
      eventId: `reply:${row.id}`,
      hostId: row.host_id ?? fallbackHostId,
      kind: 'session.replied',
      occurredAt: row.recorded_at,
      provider: row.provider,
    });
  }

  return { events, nextReplyId };
};

export const waitForLifecycleEvents = async (
  identity: IdentityStore,
  observations: ObservationStore,
  request: LifecycleWaitRequest,
  importHooks: (hostId: string) => void
): Promise<Trails.Result<LifecycleWaitBatch, Trails.TrailsError>> => {
  const database = identity.databaseConnection();
  const limit = Math.max(
    1,
    Math.min(200, request.limit ?? DEFAULT_LIFECYCLE_LIMIT)
  );
  const initialHostId = resolveHookImportHostId(database, request.hostId);
  if (request.afterEventId === undefined && initialHostId !== null) {
    importHooks(initialHostId);
  }
  const initialCursorResult =
    request.afterEventId === undefined
      ? Trails.Result.ok(readCurrentCursor(database))
      : parseLifecycleCursor(request.afterEventId);
  if (initialCursorResult.isErr()) {
    return initialCursorResult;
  }

  let cursor = initialCursorResult.value;
  const startedAtMs = Date.now();
  const deadline = startedAtMs + request.timeoutMs;

  const pollOnce = (): DispatchLifecycleEvent[] => {
    const hookHostId = resolveHookImportHostId(database, request.hostId);
    if (hookHostId !== null) {
      importHooks(hookHostId);
    }
    const fallbackHostId = hookHostId ?? 'local';
    const obsBatch = readObservationLifecycleBatch(
      identity,
      observations,
      cursor.obsSeq,
      limit,
      fallbackHostId
    );
    const remaining = Math.max(0, limit - obsBatch.events.length);
    const replyBatch = readReplyLifecycleBatch(
      identity,
      cursor.replyId,
      remaining,
      fallbackHostId
    );
    cursor = {
      obsSeq: obsBatch.nextObsSeq,
      replyId: replyBatch.nextReplyId,
    };
    return [...obsBatch.events, ...replyBatch.events];
  };

  let events = pollOnce();
  while (events.length === 0 && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await setTimeout(Math.min(request.pollIntervalMs, remaining));
    events = pollOnce();
  }

  return Trails.Result.ok({
    elapsedMs: Math.max(0, Date.now() - startedAtMs),
    events,
    nextEventId: formatLifecycleCursor(cursor),
  });
};
