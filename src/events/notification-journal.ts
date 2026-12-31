import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';

import type { DispatchLifecycleEvent } from '../daemon/worker-daemon.js';
import type {
  Firing,
  Subscribe,
  Subscription,
} from './notification-contract.js';
import { firingSchema, subscriptionSchema } from './notification-contract.js';

export const initializeSubscriptions = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_subscriptions (
      host_id TEXT NOT NULL REFERENCES hosts(id),
      id TEXT NOT NULL,
      source_id TEXT NOT NULL REFERENCES conversations(id),
      target_id TEXT NOT NULL REFERENCES conversations(id),
      target_generation INTEGER NOT NULL,
      target_session TEXT NOT NULL,
      request TEXT NOT NULL,
      created_at TEXT NOT NULL,
      after_sequence INTEGER NOT NULL,
      after_closed_generation INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','cancelled','fired')),
      PRIMARY KEY(host_id,id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS active_session_subscriptions
      ON session_subscriptions(host_id,source_id) WHERE state='active';
    CREATE TABLE IF NOT EXISTS session_firings (
      sequence INTEGER PRIMARY KEY,
      host_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      payload TEXT NOT NULL,
      UNIQUE(host_id, subscription_id, event_key),
      FOREIGN KEY(host_id,subscription_id) REFERENCES session_subscriptions(host_id,id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS session_firing_history
      ON session_firings(host_id,subscription_id,sequence);
    CREATE TABLE IF NOT EXISTS session_deliveries (
      firing INTEGER PRIMARY KEY REFERENCES session_firings(sequence),
      attempt_id TEXT,
      phase TEXT NOT NULL DEFAULT 'pending' CHECK(phase IN ('pending','held','linked'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pending_session_deliveries
      ON session_deliveries(firing) WHERE phase='pending';
  `);
};

export interface SubscriptionRow {
  request: string;
  state: Subscription['state'];
  created_at: string;
  after_sequence: number;
  after_closed_generation: number;
}

export const readSubscription = (
  db: Database,
  hostId: string,
  id: string
): SubscriptionRow | null =>
  db
    .query<SubscriptionRow, [string, string]>(
      'SELECT request,state,created_at,after_sequence,after_closed_generation FROM session_subscriptions WHERE host_id=? AND id=?'
    )
    .get(hostId, id);

// A pre-delivery journal may contain local-only history. Never queue it
// retroactively or assume an inbox was initialized by a read-only process.
const deliveryReceipt = (db: Database, sequence: number) => {
  const job = db
    .query<{ attempt_id: string | null; phase: string }, [number]>(
      'SELECT attempt_id,phase FROM session_deliveries WHERE firing=?'
    )
    .get(sequence);
  if (job === null) {
    return null;
  }
  const attemptId = job.attempt_id;
  if (attemptId === null) {
    return { attemptId, messageId: null, status: job.phase };
  }
  const attempt = db
    .query<{ message_id: string; status: string }, [string]>(
      'SELECT message_id,status FROM inbox_delivery_attempts WHERE id=?'
    )
    .get(attemptId);
  return {
    attemptId,
    messageId: attempt?.message_id ?? null,
    status:
      job.phase === 'held' && attempt?.status === 'reserved'
        ? 'held'
        : (attempt?.status ?? 'held'),
  };
};

export const subscriptionStatus = (
  db: Database,
  hostId: string,
  id: string
): Subscription => {
  const row = readSubscription(db, hostId, id);
  if (row === null) {
    throw new Error('Subscription disappeared during transaction');
  }
  const latest = db
    .query<{ payload: string; sequence: number }, [string, string]>(
      'SELECT sequence,payload FROM session_firings WHERE host_id=? AND subscription_id=? ORDER BY sequence DESC LIMIT 1'
    )
    .get(hostId, id);
  const count = db
    .query<{ total: number }, [string, string]>(
      'SELECT count(*) AS total FROM session_firings WHERE host_id=? AND subscription_id=?'
    )
    .get(hostId, id);
  const {
    action: _action,
    confirm: _confirm,
    ...details
  } = JSON.parse(row.request) as Subscribe;
  return subscriptionSchema.parse({
    ...details,
    fireCount: count?.total ?? 0,
    latest:
      latest === null
        ? null
        : {
            ...JSON.parse(latest.payload),
            delivery: deliveryReceipt(db, latest.sequence),
          },
    state: row.state,
  });
};

export const correlation = (
  hostId: string,
  sourceId: string,
  eventId: string
): string =>
  createHash('sha256')
    .update(JSON.stringify([hostId, sourceId, eventId]))
    .digest('hex');

// This runs under the same immediate write transaction as the worker cursor,
// managed exit claim, or explicit completion. It performs no external I/O.
export const recordFiring = (
  db: Database,
  hostId: string,
  request: Subscribe,
  firing: Firing
): void => {
  const inserted = db.run(
    `INSERT INTO session_firings(host_id,subscription_id,event_key,payload)
     VALUES(?,?,?,?) ON CONFLICT(host_id,subscription_id,event_key) DO NOTHING`,
    [
      hostId,
      request.subscriptionId,
      firing.correlationId,
      JSON.stringify(firingSchema.parse(firing)),
    ]
  );
  if (inserted.changes === 0) {
    return;
  }
  db.run('INSERT INTO session_deliveries(firing) VALUES(?)', [
    inserted.lastInsertRowid,
  ]);
  if (!request.repeat) {
    db.run(
      "UPDATE session_subscriptions SET state='fired' WHERE host_id=? AND id=? AND state='active'",
      [hostId, request.subscriptionId]
    );
  }
};

const resultFor = (event: DispatchLifecycleEvent): string => {
  if (event.kind === 'session.blocked') {
    return 'The session is blocked and may need operator input.';
  }
  if (event.kind === 'session.turn_stopped') {
    return 'A turn stopped. Task completion is unconfirmed.';
  }
  const code = event.detail.exitCode;
  return Number.isSafeInteger(code)
    ? `The session exited with code ${String(code)}. Task completion is unconfirmed.`
    : 'The session exited. Task completion is unconfirmed.';
};

// Match a captured hook to the verified launch at capture time, even when
// another generation is current by the time the file is imported. Never
// infer the launch from the conversation's most recent block alone. A rebind
// closes one binding and opens the next at the same millisecond. Keep both
// candidates at that boundary. Reporting a closure does not end the binding
// or change the identity of a later hook from that launch.
const managedHookExit = (db: Database, event: DispatchLifecycleEvent) => {
  const native = event.detail.session_id;
  if (
    typeof native !== 'string' ||
    event.conversationId === null ||
    !db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='managed_rex_launches'"
      )
      .get()
  ) {
    return null;
  }
  const matches = db
    .query<
      { generation: number; idempotency_key: string },
      [string, string, string, string]
    >(
      `SELECT l.generation,l.idempotency_key
     FROM runtime_bindings b JOIN managed_rex_launches l USING(host_id,conversation_id,generation)
     WHERE b.host_id=?1 AND b.conversation_id=?2 AND b.native_conversation_id=?3
       AND b.authority='manage' AND b.bound_at<=?4 AND (b.ended_at IS NULL OR b.ended_at>=?4)
       AND l.state IN ('ready','closed')
       AND b.rex_block_id=CASE WHEN json_valid(l.receipt) THEN json_extract(l.receipt,'$.blockId') END
     LIMIT 2`
    )
    .all(event.hostId, event.conversationId, native, event.occurredAt);
  if (matches.length > 1) {
    return 'ambiguous' as const;
  }
  return matches[0] ?? null;
};

const predatesSubscription = (
  row: SubscriptionRow,
  occurredAt: string,
  sequence: number | undefined,
  generation: unknown
): boolean =>
  (sequence !== undefined && sequence <= row.after_sequence) ||
  (typeof generation === 'number' &&
    generation <= row.after_closed_generation) ||
  !(Date.parse(occurredAt) >= Date.parse(row.created_at));

const identifiesRun = (
  request: Subscribe,
  event: DispatchLifecycleEvent,
  launchKey: unknown
): boolean =>
  request.runId === undefined ||
  request.runId === event.correlationId ||
  request.runId === launchKey;

export const captureLifecycleNotification = (
  db: Database,
  event: DispatchLifecycleEvent,
  sequence?: number
): void => {
  const { kind, hostId, conversationId } = event;
  if (
    conversationId === null ||
    (kind !== 'session.blocked' &&
      kind !== 'session.exited' &&
      kind !== 'session.turn_stopped')
  ) {
    return;
  }
  const rows = db
    .query<SubscriptionRow, [string, string]>(
      `SELECT request,state,created_at,after_sequence,after_closed_generation FROM session_subscriptions
     WHERE host_id=? AND source_id=? AND state='active'`
    )
    .all(hostId, conversationId);
  if (rows.length === 0) {
    return;
  }
  const launch =
    kind === 'session.exited' && sequence !== undefined
      ? managedHookExit(db, event)
      : null;
  if (launch === 'ambiguous') {
    return;
  }
  const generation = launch?.generation ?? event.detail.launchGeneration;
  const eventId = launch
    ? `rex-exit:${launch.idempotency_key}:${launch.generation}`
    : event.eventId;
  for (const row of rows) {
    const request = JSON.parse(row.request) as Subscribe;
    if (
      !request.signals.includes(kind) ||
      predatesSubscription(row, event.occurredAt, sequence, generation) ||
      !identifiesRun(
        request,
        event,
        launch?.idempotency_key ?? event.detail.idempotencyKey
      )
    ) {
      continue;
    }
    recordFiring(db, hostId, request, {
      correlationId: correlation(hostId, conversationId, eventId),
      links: request.links,
      occurredAt: event.occurredAt,
      result: resultFor(event),
      signal: kind,
    });
  }
};
