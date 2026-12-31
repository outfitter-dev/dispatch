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
    .query<{ payload: string }, [string, string]>(
      'SELECT payload FROM session_firings WHERE host_id=? AND subscription_id=? ORDER BY sequence DESC LIMIT 1'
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
    latest: latest === null ? null : JSON.parse(latest.payload),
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
  if (inserted.changes === 1 && !request.repeat) {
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
  for (const row of rows) {
    const request = JSON.parse(row.request) as Subscribe;
    if (
      !request.signals.includes(kind) ||
      (sequence !== undefined && sequence <= row.after_sequence) ||
      (typeof event.detail.launchGeneration === 'number' &&
        event.detail.launchGeneration <= row.after_closed_generation) ||
      !(Date.parse(event.occurredAt) >= Date.parse(row.created_at)) ||
      (request.runId !== undefined &&
        request.runId !== event.correlationId &&
        request.runId !== event.detail.idempotencyKey)
    ) {
      continue;
    }
    recordFiring(db, hostId, request, {
      correlationId: correlation(hostId, conversationId, event.eventId),
      links: request.links,
      occurredAt: event.occurredAt,
      result: resultFor(event),
      signal: kind,
    });
  }
};
