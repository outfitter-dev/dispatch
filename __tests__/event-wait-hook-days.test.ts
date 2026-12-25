import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerAgent } from '../src/admin/store.js';
import { appendHookRecord } from '../src/hooks/capture.js';
import { dailyHookFiles } from '../src/ingress/daily-hook-files.js';
import {
  canonicalHookSourceKey,
  importHookFile,
} from '../src/ingress/hook-file.js';
import { waitForAgentLifecycle } from '../src/runtime/event-wait.js';
import { importRecentCodexHooks } from '../src/runtime/rex-codex-start.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { codexThreadId } from './worker-daemon-fixture.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A worker whose turn just ended and was captured in the previous UTC day's file. */
const setup = () => {
  const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-wait-days-'));
  const identity = openIdentityStore(':memory:').unwrap();
  const observations = new ObservationStore(identity);
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const nativeSessionId = codexThreadId();
  const worker = registerAgent(identity, {
    hostId: host.id,
    nativeSessionId,
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  const yesterday = new Date(Date.now() - DAY_MS);
  for (const hookEventName of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    appendHookRecord(
      hookDir,
      {
        captured_at: new Date(Date.now() - 5000).toISOString(),
        hook_event_name: hookEventName,
        schema_version: 1,
        session_id: nativeSessionId,
        source: 'codex',
      },
      yesterday
    );
  }
  return {
    close: (): void => {
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    },
    hookDir,
    hostId: host.id,
    identity,
    observations,
    worker,
  };
};

describe('Waits read hook captures from the previous UTC day', () => {
  test('lists the previous and current day files that exist, oldest first', () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-hook-days-'));
    try {
      const now = new Date('2026-12-10T00:00:02.000Z');
      expect(dailyHookFiles(hookDir, now)).toEqual([]);
      writeFileSync(join(hookDir, '2026-12-08.jsonl'), '');
      writeFileSync(join(hookDir, '2026-12-09.jsonl'), '');
      expect(dailyHookFiles(hookDir, now)).toEqual([
        { day: '2026-12-09', path: join(hookDir, '2026-12-09.jsonl') },
      ]);
      writeFileSync(join(hookDir, '2026-12-10.jsonl'), '');
      expect(dailyHookFiles(hookDir, now).map((file) => file.day)).toEqual([
        '2026-12-09',
        '2026-12-10',
      ]);
    } finally {
      rmSync(hookDir, { force: true, recursive: true });
    }
  });

  test('an agent wait sees a turn that ended before UTC midnight', async () => {
    const fixture = setup();
    try {
      const waited = await waitForAgentLifecycle(
        fixture.identity,
        {
          agentId: fixture.worker.canonicalConversationId,
          hookStateDir: fixture.hookDir,
          pollIntervalMs: 10,
          timeoutMs: 100,
          until: ['done'],
        },
        fixture.observations
      );
      expect(waited.unwrap()).toMatchObject({
        matched: true,
        target: { state: 'done' },
        timedOut: false,
      });
    } finally {
      fixture.close();
    }
  });

  test('a lifecycle wait sees events captured before UTC midnight', async () => {
    const fixture = setup();
    try {
      const waited = await waitForAgentLifecycle(
        fixture.identity,
        {
          afterEventId: 'obs:0,reply:0',
          hookStateDir: fixture.hookDir,
          hostId: fixture.hostId,
          pollIntervalMs: 10,
          timeoutMs: 100,
          until: [],
        },
        fixture.observations
      );
      expect(waited.unwrap().events?.map((event) => event.kind)).toEqual([
        'session.started',
        'session.working',
        'session.turn_stopped',
      ]);
    } finally {
      fixture.close();
    }
  });

  test('a Codex cold start reads the previous day without importing it a second time', () => {
    const fixture = setup();
    try {
      const stored = (): number =>
        fixture.identity
          .databaseConnection()
          .query<{ total: number }, []>(
            'SELECT count(*) AS total FROM observation_events'
          )
          .get()?.total ?? 0;

      importRecentCodexHooks(
        fixture.observations,
        fixture.hostId,
        fixture.hookDir
      );
      expect(stored()).toBe(3);

      // The worker daemon and waits read the same file under the shared
      // source, so they find nothing left to import.
      for (const file of dailyHookFiles(fixture.hookDir, new Date())) {
        const summary = importHookFile(fixture.observations, {
          hostId: fixture.hostId,
          key: canonicalHookSourceKey('codex', file.path, file.day),
          path: file.path,
          profileKey: 'default',
          provider: 'codex',
        }).unwrap();
        expect(summary.observations).toBe(0);
      }
      importRecentCodexHooks(
        fixture.observations,
        fixture.hostId,
        fixture.hookDir
      );
      expect(stored()).toBe(3);
    } finally {
      fixture.close();
    }
  });
});
