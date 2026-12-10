import { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';

import { createStreamLedger } from './stream-ledger.js';

interface ProbeRow {
  acknowledged: number;
  id: string;
  result: string | null;
}

export const openInvocationLedger = (path: string, gateway: string) => {
  const descriptor = openSync(
    path,
    constants.O_RDWR + constants.O_NOFOLLOW + constants.O_CREAT,
    0o600
  );
  try {
    const stats = fstatSync(descriptor);
    if (
      !stats.isFile() ||
      stats.nlink !== 1 ||
      stats.uid !== process.getuid?.() ||
      stats.mode % 0o1000 !== 0o600
    ) {
      throw new Error('The invocation ledger must be a private regular file');
    }
  } finally {
    closeSync(descriptor);
  }
  const database = new Database(path, { strict: true });
  let stream: ReturnType<typeof createStreamLedger>;
  try {
    database.run(`
      CREATE TABLE IF NOT EXISTS hosted_probes (
        gateway TEXT NOT NULL,
        id TEXT NOT NULL,
        result TEXT,
        acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
        PRIMARY KEY (gateway, id),
        CHECK (acknowledged = 0 OR result IS NOT NULL)
      ) STRICT
    `);
    const legacyGateway = gateway.includes('/hosts/')
      ? gateway.replace('/hosts/', '/stations/')
      : null;
    if (legacyGateway !== null && legacyGateway !== gateway) {
      database
        .transaction(() => {
          database.run(
            'INSERT OR IGNORE INTO hosted_probes (gateway, id, result, acknowledged) SELECT ?, id, result, acknowledged FROM hosted_probes WHERE gateway = ?',
            [gateway, legacyGateway]
          );
          database.run('DELETE FROM hosted_probes WHERE gateway = ?', [
            legacyGateway,
          ]);
        })
        .immediate();
    }
    stream = createStreamLedger(database, gateway);
  } catch (error) {
    database.close();
    throw error;
  }

  const admit = database.query(
    'INSERT OR IGNORE INTO hosted_probes (gateway, id) VALUES (?, ?)'
  );
  const complete = database.query(
    'UPDATE hosted_probes SET result = ? WHERE gateway = ? AND id = ? AND result IS NULL'
  );
  const acknowledge = database.query(
    'UPDATE hosted_probes SET acknowledged = 1 WHERE gateway = ? AND id = ?'
  );
  const get = database.query<ProbeRow, [string, string]>(
    'SELECT id, result, acknowledged FROM hosted_probes WHERE gateway = ? AND id = ?'
  );
  const pendingAck = database.query<{ id: string }, [string]>(
    'SELECT id FROM hosted_probes WHERE gateway = ? AND result IS NOT NULL AND acknowledged = 0 ORDER BY rowid LIMIT 1'
  );
  const latest = database.query<ProbeRow, [string]>(
    'SELECT id, result, acknowledged FROM hosted_probes WHERE gateway = ? ORDER BY rowid DESC LIMIT 1'
  );
  const counts = database.query<{ executions: number }, [string]>(
    'SELECT count(result) AS executions FROM hosted_probes WHERE gateway = ?'
  );

  const approve = database.transaction((id: string, execute: () => string) => {
    const invocation = get.get(gateway, id);
    if (!invocation || invocation.result !== null) {
      return false;
    }
    return complete.run(execute(), gateway, id).changes === 1;
  });

  return {
    acknowledge: (id: string) => acknowledge.run(gateway, id),
    admit: (id: string) => admit.run(gateway, id),
    approve: approve.immediate,
    close: () => database.close(),
    pendingAck: () => pendingAck.get(gateway)?.id,
    receiveStream: stream.receive,
    status: () => ({
      executions: counts.get(gateway)?.executions ?? 0,
      invocation: latest.get(gateway),
    }),
    streamIdentity: stream.identity,
    wasExecuted: (id: string) =>
      typeof get.get(gateway, id)?.result === 'string',
  };
};
