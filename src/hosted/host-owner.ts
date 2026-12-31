import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { HostIdentity } from './host-auth.js';
import { hostScope } from './host-auth.js';

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      'code' in error &&
      error.code === 'ESRCH'
    );
  }
};
/** Check without writing to a possibly restored ledger or consuming its checkpoint. */
export const assertLocalHostIdle = (database: Database, host: HostIdentity) => {
  if (
    !database
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosted_local_owners'"
      )
      .get()
  ) {
    return;
  }
  const scope = hostScope(host);
  const prior = database
    .query<{ pid: number }, [string]>(
      'SELECT pid FROM hosted_local_owners WHERE scope=?'
    )
    .get(scope);
  // A reused PID or an inaccessible process holds conservatively. Only a
  // kernel-confirmed absent process permits recovery without graceful release.
  if (prior && (prior.pid <= 0 || isAlive(prior.pid))) {
    throw new Error('host_already_running');
  }
};

/** A live local writer must finish before another process can recover its native attempt. */
export const claimLocalHostOwner = (database: Database, host: HostIdentity) => {
  database.run(`CREATE TABLE IF NOT EXISTS hosted_local_owners (
    scope TEXT PRIMARY KEY, pid INTEGER NOT NULL, token TEXT NOT NULL
  ) STRICT`);
  const scope = hostScope(host);
  const token = randomUUID();
  database
    .transaction(() => {
      assertLocalHostIdle(database, host);
      database.run(
        'INSERT OR REPLACE INTO hosted_local_owners VALUES (?,?,?)',
        [scope, process.pid, token]
      );
    })
    .immediate();
  return () => {
    database.run('DELETE FROM hosted_local_owners WHERE scope=? AND token=?', [
      scope,
      token,
    ]);
  };
};
