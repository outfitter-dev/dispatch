import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import type { WorkerDaemonOptions } from '../src/daemon/worker-daemon.js';
import type { ManagedRexSnapshot } from '../src/runtime/managed-reconcile.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import {
  fakeRexEvents,
  launchOwnedChild,
  rexBlockClosed,
  rexBlockEvent,
} from './worker-daemon-fixture.js';

const until = async (condition: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) {
    await sleep(10);
  }
};

const setup = () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-rex-'));
  const identity = openIdentityStore(join(stateDir, 'identity.db')).unwrap();
  const world = launchOwnedChild(identity);
  const rex = fakeRexEvents();
  const events: string[] = [];
  let snapshot: ManagedRexSnapshot = world.running;
  let inspections = 0;
  const start = (overrides: Partial<WorkerDaemonOptions> = {}) =>
    startWorkerDaemon({
      hookStateDir: join(stateDir, 'hooks'),
      hostId: world.hostId,
      identity,
      onLifecycleEvent: (event) => {
        events.push(event.kind);
      },
      pollIntervalMs: 0,
      reconcileClient: {
        inspect: () => {
          inspections += 1;
          return snapshot;
        },
      },
      rexServer: world.workspace.server,
      spawnRexEvents: rex.spawn,
      ...overrides,
    });
  return {
    close: (): void => {
      identity.close();
      rmSync(stateDir, { force: true, recursive: true });
    },
    events,
    identity,
    inspections: (): number => inspections,
    rex,
    setSnapshot: (next: ManagedRexSnapshot): void => {
      snapshot = next;
    },
    start,
    world,
  };
};

describe('Worker daemon Rex event stream', () => {
  test('an observe-only daemon reports Rex transitions without writing notices or launch state', async () => {
    const fixture = setup();
    try {
      fixture.setSnapshot(fixture.world.exited);
      const daemon = fixture.start({ observeOnly: true });
      await until(() => fixture.rex.processes.length === 1);
      fixture.rex.processes[0]?.line(
        rexBlockEvent('block:child', 'program_status_changed', {
          state: 'blocked',
        })
      );
      fixture.rex.processes[0]?.line(rexBlockClosed('block:child'));
      await until(() => fixture.events.includes('session.blocked'));
      await sleep(100);
      await daemon.stop();

      expect(fixture.events).toEqual(['session.blocked']);
      expect(fixture.world.parentNotices()).toBe(0);
      expect(fixture.world.launchState()).toBe('ready');
      expect(fixture.inspections()).toBe(0);
    } finally {
      fixture.close();
    }
  });

  test('a managing daemon notifies the parent of a blocked child and a closed launch', async () => {
    const fixture = setup();
    try {
      const daemon = fixture.start();
      await until(() => fixture.rex.processes.length === 1);
      fixture.rex.processes[0]?.line(
        rexBlockEvent('block:child', 'program_status_changed', {
          state: 'blocked',
        })
      );
      await until(() => fixture.events.includes('session.blocked'));
      fixture.setSnapshot(fixture.world.exited);
      fixture.rex.processes[0]?.line(rexBlockClosed('block:child'));
      await until(() => fixture.events.includes('session.exited'));
      await daemon.stop();

      expect(fixture.events).toEqual(['session.blocked', 'session.exited']);
      expect(fixture.world.parentNotices()).toBe(2);
      expect(fixture.world.launchState()).toBe('closed');
    } finally {
      fixture.close();
    }
  });
});
