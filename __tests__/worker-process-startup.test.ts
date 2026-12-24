import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { codexThreadId } from './worker-daemon-fixture.js';

const SERVER_ENTRY = join(import.meta.dir, '..', 'bin', 'server.ts');

/**
 * A database with one observation waiting for the worker, whose event cursor
 * refuses updates so the worker's first tick fails.
 */
const seedFailingFirstTick = (databasePath: string): void => {
  const identity = openIdentityStore(databasePath).unwrap();
  try {
    const host = identity.ensureHost({ name: 'local' }).unwrap();
    const database = identity.databaseConnection();
    database.run(`CREATE TABLE worker_event_cursors (
      host_id TEXT NOT NULL,
      source TEXT NOT NULL,
      last_cursor INTEGER NOT NULL CHECK(last_cursor >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(host_id, source)
    ) STRICT`);
    database.run(
      "INSERT INTO worker_event_cursors VALUES (?, 'observations', 0, ?)",
      [host.id, new Date().toISOString()]
    );
    database.run(`CREATE TRIGGER worker_event_cursors_refuse_update
      BEFORE UPDATE ON worker_event_cursors
      BEGIN SELECT RAISE(ABORT, 'cursor update refused'); END`);
    const nativeConversationId = codexThreadId();
    new ObservationStore(identity)
      .recordNativeObservation({
        envelope: {
          captured_at: new Date().toISOString(),
          hook_event_name: 'SessionStart',
          schema_version: 1,
          session_id: nativeConversationId,
          source: 'codex',
        },
        nativeKey: {
          hostId: host.id,
          nativeConversationId,
          profileKey: 'default',
          provider: 'codex',
        },
      })
      .unwrap();
  } finally {
    identity.close();
  }
};

describe('bin/server.ts worker startup', () => {
  test('exits with a failure when its first tick fails', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-worker-startup-'));
    const hookDir = join(stateDir, 'hooks');
    mkdirSync(hookDir, { mode: 0o700 });
    const databasePath = join(stateDir, 'identity.db');
    seedFailingFirstTick(databasePath);
    const worker = Bun.spawn([process.execPath, SERVER_ENTRY, 'worker'], {
      cwd: stateDir,
      env: {
        DISPATCH_HOOK_STATE_DIR: hookDir,
        DISPATCH_HOST_NAME: 'local',
        DISPATCH_NEXT_DB: databasePath,
        DISPATCH_POLL_MS: '50',
        HOME: stateDir,
        // No Rex on PATH: the worker must not reach a real Rex server.
        PATH: stateDir,
      },
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'ignore',
    });
    try {
      const exitCode = await Promise.race([
        worker.exited,
        Bun.sleep(20_000).then(() => 'still running' as const),
      ]);
      expect(exitCode).toBe(1);
      expect(await new Response(worker.stderr).text()).toContain(
        'cursor update refused'
      );
    } finally {
      worker.kill('SIGKILL');
      await worker.exited;
      rmSync(stateDir, { force: true, recursive: true });
    }
  }, 40_000);
});
