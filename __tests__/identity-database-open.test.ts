import { describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  openIdentityDatabase,
  secureDatabaseFile,
} from '../src/store/identity/database.js';

const missingFile = (): Error =>
  Object.assign(new Error('ENOENT: no such file or directory'), {
    code: 'ENOENT',
  });

describe('Opening a new identity database from several processes', () => {
  test('a short-lived CLI connection cannot unlink a running worker’s WAL files', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-worker-wal-'));
    const path = join(stateDir, 'identity.db');
    const worker = openIdentityDatabase(path).unwrap();
    try {
      const shared = statSync(`${path}-shm`);
      // A second resource in the worker process must also preserve the lock.
      const secondary = openIdentityDatabase(path).unwrap();
      secondary.close();
      const cli = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `
        import { Database } from 'bun:sqlite';
        const db = new Database(process.env.PROBE_DB, {readwrite:true,create:false});
        db.query('SELECT count(*) FROM hosts').get();
        db.close();
      `,
        ],
        { env: { PROBE_DB: path }, stderr: 'pipe' }
      );
      expect(cli.stderr.toString()).toBe('');
      expect(cli.exitCode).toBe(0);
      expect(statSync(`${path}-shm`, { throwIfNoEntry: false })?.ino).toBe(
        shared.ino
      );
      expect(worker.query('SELECT count(*) AS total FROM hosts').get()).toEqual(
        { total: 0 }
      );
    } finally {
      worker.close();
      rmSync(stateDir, { force: true, recursive: true });
    }
  });

  test('accepts a database file another process created first', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-db-open-'));
    const path = join(stateDir, 'identity.db');
    try {
      let firstCall = true;
      // The first look finds nothing; before this process can create the
      // file, another process creates it.
      secureDatabaseFile(path, true, (target, flags, mode) => {
        if (firstCall) {
          firstCall = false;
          writeFileSync(path, '', { mode: 0o644 });
          throw missingFile();
        }
        return openSync(target, flags, mode);
      });
      // oxlint-disable-next-line no-bitwise -- Masks the permission bits.
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(stateDir, { force: true, recursive: true });
    }
  });

  test('still refuses a link that appears in place of the file', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-db-open-'));
    const path = join(stateDir, 'identity.db');
    const elsewhere = join(stateDir, 'elsewhere.db');
    try {
      writeFileSync(elsewhere, '');
      let firstCall = true;
      expect(() =>
        secureDatabaseFile(path, true, (target, flags, mode) => {
          if (firstCall) {
            firstCall = false;
            symlinkSync(elsewhere, path);
            throw missingFile();
          }
          return openSync(target, flags, mode);
        })
      ).toThrow();
    } finally {
      rmSync(stateDir, { force: true, recursive: true });
    }
  });
});
