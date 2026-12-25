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

import { secureDatabaseFile } from '../src/store/identity/database.js';

const missingFile = (): Error =>
  Object.assign(new Error('ENOENT: no such file or directory'), {
    code: 'ENOENT',
  });

describe('Opening a new identity database from several processes', () => {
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
