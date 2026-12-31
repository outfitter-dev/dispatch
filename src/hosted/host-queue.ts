import { createHash } from 'node:crypto';

import { resultCutoff } from './correspondence-retention.js';
import { hostEvents } from './host-events.js';
import type { HostIdentity } from './host-auth.js';
import { hostScope } from './host-auth.js';
import type { HostedSqlDatabase } from './sql.js';

export interface HostAdmission {
  localMessageId: string | null;
  reference: string;
  state: 'admitted' | 'held' | 'rejected';
}
interface QueuedEnvelope {
  actorId: string;
  grantId: string;
  receipt: {
    body: string;
    createdAt: string;
    expiresAt: string;
    id: string;
    originConversationId: string;
    target: unknown;
  };
  tenantId: string;
}
interface QueueRow {
  digest: string;
  envelope: string;
  operation_id: string;
  outcome: string | null;
  sequence: number;
}
export const hostIntentDigest = (envelope: QueuedEnvelope) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        actorId: envelope.actorId,
        grantId: envelope.grantId,
        receipt: {
          body: envelope.receipt.body,
          createdAt: envelope.receipt.createdAt,
          expiresAt: envelope.receipt.expiresAt,
          id: envelope.receipt.id,
          originConversationId: envelope.receipt.originConversationId,
          target: envelope.receipt.target,
        },
        tenantId: envelope.tenantId,
      })
    )
    .digest('hex');

export const ensureDeliveryLog = (database: HostedSqlDatabase) => {
  database.run(
    `CREATE TABLE IF NOT EXISTS hosted_host_deliveries(scope TEXT NOT NULL,sequence INTEGER NOT NULL,operation_id TEXT NOT NULL,digest TEXT NOT NULL,envelope TEXT NOT NULL,outcome TEXT,PRIMARY KEY(scope,sequence),UNIQUE(scope,operation_id)) STRICT`
  );
};

/** The log contains only committed mailbox intents. Consumer ACKs describe local admission, not provider acceptance. */
export const openHostQueue = (
  database: HostedSqlDatabase,
  host: HostIdentity,
  now: () => number = Date.now
) => {
  const scope = hostScope(host);
  database.run(
    `CREATE TABLE IF NOT EXISTS hosted_host_connections(scope TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0) STRICT`
  );
  ensureDeliveryLog(database);
  database.run(
    'INSERT OR IGNORE INTO hosted_host_connections(scope) VALUES (?)',
    [scope]
  );
  const connection = database.query<
    { cursor: number; generation: number },
    [string]
  >('SELECT cursor,generation FROM hosted_host_connections WHERE scope=?');
  const current = () => {
    const value = connection.get(scope);
    if (!value) {
      throw new Error('host_unavailable');
    }
    return value;
  };
  const byId = database.query<QueueRow, [string, string]>(
    'SELECT * FROM hosted_host_deliveries WHERE scope=? AND operation_id=?'
  );
  const bySequence = database.query<QueueRow, [string, number]>(
    'SELECT * FROM hosted_host_deliveries WHERE scope=? AND sequence=?'
  );
  const maximum = database.query<{ sequence: number }, [string]>(
    'SELECT coalesce(max(sequence),0) AS sequence FROM hosted_host_deliveries WHERE scope=?'
  );
  const claim = database.transaction(() => {
    const generation = current().generation + 1;
    if (!Number.isSafeInteger(generation)) {
      throw new TypeError('generation_exhausted');
    }
    database.run(
      'UPDATE hosted_host_connections SET generation=? WHERE scope=?',
      [generation, scope]
    );
    return generation;
  });
  const enqueue = database.transaction(
    (envelopes: readonly QueuedEnvelope[]) => {
      for (const envelope of envelopes) {
        const digest = hostIntentDigest(envelope);
        const existing = byId.get(scope, envelope.receipt.id);
        if (existing) {
          if (existing.digest !== digest) {
            throw new Error('operation_conflict');
          }
          continue;
        }
        const sequence = (maximum.get(scope)?.sequence ?? 0) + 1;
        if (!Number.isSafeInteger(sequence)) {
          throw new TypeError('sequence_exhausted');
        }
        database.run(
          'INSERT INTO hosted_host_deliveries(scope,sequence,operation_id,digest,envelope) VALUES (?,?,?,?,?)',
          [
            scope,
            sequence,
            envelope.receipt.id,
            digest,
            JSON.stringify(envelope),
          ]
        );
      }
    }
  );
  const advance = (cursor: number) => {
    database.run('UPDATE hosted_host_connections SET cursor=? WHERE scope=?', [
      cursor,
      scope,
    ]);
  };
  const ack = database.transaction(
    (
      generation: number,
      sequence: number,
      operationId: string,
      outcome: HostAdmission | null
    ) => {
      const live = current();
      if (live.generation !== generation) {
        throw new Error('connection_superseded');
      }
      const row = bySequence.get(scope, sequence);
      if (!row || row.operation_id !== operationId) {
        throw new Error('operation_unavailable');
      }
      if (row.envelope === '') {
        // A late ACK can account for a purged slot, never repopulate it.
        if (sequence > live.cursor + 1) {
          throw new Error('sequence_gap');
        }
        if (sequence === live.cursor + 1) {
          advance(sequence);
        }
        return;
      }
      // A bodyless reconciliation may find no local record. Advance over
      // this withheld slot without inventing an admission or clearing one.
      if (outcome === null) {
        if (row.outcome !== null || sequence !== live.cursor + 1) {
          throw new Error('admission_conflict');
        }
        advance(sequence);
        return;
      }
      const encoded = JSON.stringify(outcome);
      if (row.outcome !== null) {
        if (row.outcome !== encoded) {
          throw new Error('admission_conflict');
        }
        if (sequence === live.cursor + 1) {
          advance(sequence);
        }
        return;
      }
      if (sequence !== live.cursor + 1) {
        throw new Error('sequence_gap');
      }
      database.run(
        'UPDATE hosted_host_deliveries SET outcome=? WHERE scope=? AND sequence=?',
        [encoded, scope, sequence]
      );
      advance(sequence);
    }
  );
  const next = database.transaction(() => {
    const { cursor } = current();
    let row = bySequence.get(scope, cursor + 1);
    if (row?.envelope === '') {
      const nextLive = database
        .query<{ sequence: number }, [string, number]>(
          "SELECT sequence FROM hosted_host_deliveries WHERE scope=? AND sequence>? AND envelope<>'' ORDER BY sequence LIMIT 1"
        )
        .get(scope, cursor);
      const end = nextLive
        ? nextLive.sequence - 1
        : (maximum.get(scope)?.sequence ?? cursor);
      const count = database
        .query<{ n: number }, [string, number, number]>(
          "SELECT count(*) AS n FROM hosted_host_deliveries WHERE scope=? AND sequence>? AND sequence<=? AND envelope=''"
        )
        .get(scope, cursor, end);
      if (count?.n !== end - cursor) {
        throw new Error('sequence_gap');
      }
      advance(end);
      row = bySequence.get(scope, end + 1);
    } else if (!row && (maximum.get(scope)?.sequence ?? 0) > cursor) {
      throw new Error('sequence_gap');
    }
    return row
      ? {
          digest: row.digest,
          envelope: JSON.parse(row.envelope) as unknown,
          operationId: row.operation_id,
          sequence: row.sequence,
        }
      : null;
  });
  return {
    ack: ack.immediate,
    admission(operationId: string) {
      const row = byId.get(scope, operationId);
      return row?.outcome ? (JSON.parse(row.outcome) as HostAdmission) : null;
    },
    claim: claim.immediate,
    current,
    enqueue: enqueue.immediate,
    envelope(operationId: string) {
      const row = byId.get(scope, operationId);
      if (!row) {
        throw new Error('operation_unavailable');
      }
      if (row.envelope === '') {
        throw new Error('result_expired');
      }
      return JSON.parse(row.envelope) as unknown;
    },
    events: (after?: string) =>
      hostEvents(database, scope, resultCutoff(now()), after),
    lastOperationId() {
      const row = bySequence.get(scope, maximum.get(scope)?.sequence ?? 0);
      return row?.operation_id;
    },
    next: next.immediate,
    /** Delivers every operation again. A host answers a known one with the same outcome. */
    rewind() {
      advance(0);
    },
  };
};
