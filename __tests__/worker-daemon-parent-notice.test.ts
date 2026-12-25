import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Trails from '@ontrails/core';

import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import { appendHookRecord } from '../src/hooks/capture.js';
import { reconcileManagedLaunches } from '../src/runtime/managed-reconcile.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import type { SendMessageInput } from '../src/store/inbox/types.js';
import { launchOwnedChild } from './worker-daemon-fixture.js';

type SendFailure = 'conflict' | 'internal';

/** An inbox whose next sends fail the way the given list says, then work. */
class FlakyInbox extends InboxStore {
  failures: SendFailure[] = [];

  override send(input: SendMessageInput) {
    const failure = this.failures.shift();
    if (failure === 'internal') {
      return Trails.Result.err(
        new Trails.InternalError('Could not admit message')
      );
    }
    if (failure === 'conflict') {
      return Trails.Result.err(
        new Trails.ConflictError('Recipient is archived; unarchive it first')
      );
    }
    return super.send(input);
  }
}

const setup = (failures: SendFailure[]) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-notice-'));
  const hookDir = join(stateDir, 'hooks');
  const identity = openIdentityStore(join(stateDir, 'identity.db')).unwrap();
  const world = launchOwnedChild(identity);
  const inbox = new FlakyInbox(identity);
  const events: string[] = [];
  const daemon = startWorkerDaemon({
    hookStateDir: hookDir,
    hostId: world.hostId,
    identity,
    inbox,
    onLifecycleEvent: (event) => {
      events.push(event.kind);
    },
    pollIntervalMs: 0,
    startRexEventStream: false,
  });
  return {
    close: async (): Promise<void> => {
      await daemon.stop();
      identity.close();
      rmSync(stateDir, { force: true, recursive: true });
    },
    closeChildLaunch: (): void => {
      inbox.failures = failures;
      reconcileManagedLaunches(identity, world.hostId, {
        inspect: () => world.exited,
      }).unwrap();
    },
    daemon,
    endChildSession: (): void => {
      inbox.failures = failures;
      appendHookRecord(hookDir, {
        captured_at: new Date().toISOString(),
        hook_event_name: 'SessionEnd',
        schema_version: 1,
        session_id: world.child.nativeSessionId,
        source: 'codex',
      });
    },
    exits: (): number =>
      events.filter((kind) => kind === 'session.exited').length,
    world,
  };
};

const runTicks = async (
  daemon: { runTick: () => Promise<unknown> },
  count: number
): Promise<void> => {
  for (let tick = 0; tick < count; tick += 1) {
    await daemon.runTick();
  }
};

describe('Worker daemon parent notices survive a failed write', () => {
  test('a closed launch is reported again after its notice could not be stored', async () => {
    const fixture = setup(['internal']);
    try {
      await fixture.daemon.runTick();
      fixture.closeChildLaunch();

      await fixture.daemon.runTick();
      expect(fixture.exits()).toBe(0);
      expect(fixture.world.parentNotices()).toBe(0);

      await runTicks(fixture.daemon, 3);
      expect(fixture.exits()).toBe(1);
      expect(fixture.world.parentNotices()).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  test('a hook exit is reported again after its notice could not be stored', async () => {
    const fixture = setup(['internal']);
    try {
      await fixture.daemon.runTick();
      fixture.endChildSession();

      await fixture.daemon.runTick();
      expect(fixture.exits()).toBe(0);
      expect(fixture.world.parentNotices()).toBe(0);

      await runTicks(fixture.daemon, 3);
      expect(fixture.exits()).toBe(1);
      expect(fixture.world.parentNotices()).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  test('an exit is still reported when its notice is refused for good', async () => {
    const fixture = setup(['conflict']);
    try {
      await fixture.daemon.runTick();
      fixture.closeChildLaunch();

      await runTicks(fixture.daemon, 3);
      expect(fixture.exits()).toBe(1);
      expect(fixture.world.parentNotices()).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  test('an exit is reported without its notice once the write keeps failing', async () => {
    const fixture = setup(Array.from({ length: 50 }, () => 'internal'));
    try {
      await fixture.daemon.runTick();
      fixture.endChildSession();

      await runTicks(fixture.daemon, 4);
      expect(fixture.exits()).toBe(0);
      await runTicks(fixture.daemon, 2);
      expect(fixture.exits()).toBe(1);
      expect(fixture.world.parentNotices()).toBe(0);
    } finally {
      await fixture.close();
    }
  });
});
