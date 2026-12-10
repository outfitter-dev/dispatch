import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

export interface StreamInvocation {
  id: string;
  payload: string;
  sequence: number;
}

export const createStreamLedger = (database: Database, scope: string) => {
  database.run(`CREATE TABLE IF NOT EXISTS hosted_stream_identity (
    scope TEXT PRIMARY KEY, incarnation TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0
  ) STRICT`);
  database.run(`CREATE TABLE IF NOT EXISTS hosted_stream_receipts (
    scope TEXT NOT NULL, sequence INTEGER NOT NULL, id TEXT NOT NULL, result TEXT NOT NULL, committed_at INTEGER NOT NULL,
    PRIMARY KEY(scope, sequence), UNIQUE(scope, id)
  ) STRICT`);
  database.run(
    'INSERT OR IGNORE INTO hosted_stream_identity(scope, incarnation) VALUES (?, ?)',
    [scope, randomUUID()]
  );
  const identity = database.query<
    { cursor: number; incarnation: string },
    [string]
  >('SELECT cursor, incarnation FROM hosted_stream_identity WHERE scope = ?');
  const receipt = database.query<
    StreamInvocation & { result: string; hostCommittedAt: number },
    [string, number]
  >(
    'SELECT id, sequence, result, committed_at AS hostCommittedAt FROM hosted_stream_receipts WHERE scope = ? AND sequence = ?'
  );
  const priorId = database.query<{ sequence: number }, [string, string]>(
    'SELECT sequence FROM hosted_stream_receipts WHERE scope = ? AND id = ?'
  );
  const readIdentity = () => {
    const value = identity.get(scope);
    if (!value) {
      throw new Error('Stream identity missing');
    }
    return value;
  };
  const receive = database.transaction((invocation: StreamInvocation) => {
    const existing = receipt.get(scope, invocation.sequence);
    if (existing) {
      if (
        existing.id !== invocation.id ||
        existing.result !== invocation.payload
      ) {
        throw new Error('Stream invocation conflict');
      }
      return existing;
    }
    if (priorId.get(scope, invocation.id)) {
      throw new Error('Stream invocation conflict');
    }
    if (invocation.sequence !== readIdentity().cursor + 1) {
      throw new Error('Stream sequence gap');
    }
    const hostCommittedAt = Date.now();
    // The echo and reservation share one transaction. Provider I/O needs its own durable attempt boundary.
    database.run(
      'INSERT INTO hosted_stream_receipts(scope, sequence, id, result, committed_at) VALUES (?, ?, ?, ?, ?)',
      [
        scope,
        invocation.sequence,
        invocation.id,
        invocation.payload,
        hostCommittedAt,
      ]
    );
    database.run(
      'UPDATE hosted_stream_identity SET cursor = ? WHERE scope = ?',
      [invocation.sequence, scope]
    );
    return {
      hostCommittedAt,
      id: invocation.id,
      result: invocation.payload,
      sequence: invocation.sequence,
    };
  });
  return { identity: readIdentity, receive: receive.immediate };
};
