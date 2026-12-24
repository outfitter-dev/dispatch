import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import type { WorkerDaemonOptions } from '../src/daemon/worker-daemon.js';
import { reconcileManagedLaunches } from '../src/runtime/managed-reconcile.js';
import type { ManagedRexSnapshot } from '../src/runtime/managed-reconcile.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { fakeRexEvents, launchOwnedChild } from './worker-daemon-fixture.js';

const until = async (condition: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) {
    await sleep(10);
  }
};

const setup = () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-exit-'));
  const identity = openIdentityStore(join(stateDir, 'identity.db')).unwrap();
  const world = launchOwnedChild(identity);
  const rex = fakeRexEvents();
  const events: string[] = [];
  let snapshot: ManagedRexSnapshot = world.running;
  const start = (overrides: Partial<WorkerDaemonOptions> = {}) =>
    startWorkerDaemon({
      hookStateDir: join(stateDir, 'hooks'),
      hostId: world.hostId,
      identity,
      onLifecycleEvent: (event) => {
        events.push(event.kind);
      },
      pollIntervalMs: 0,
      reconcileClient: { inspect: () => snapshot },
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
    rex,
    setSnapshot: (next: ManagedRexSnapshot): void => {
      snapshot = next;
    },
    start,
    world,
  };
};

describe('Worker daemon notices a worker exit it did not watch', () => {
  test('a worker that exited while the daemon was down is reported when the daemon starts', async () => {
    const fixture = setup();
    try {
      fixture.setSnapshot(fixture.world.exited);
      const daemon = fixture.start();
      await until(() => fixture.events.includes('session.exited'));
      await daemon.stop();

      expect(fixture.events).toEqual(['session.exited']);
      expect(fixture.world.parentNotices()).toBe(1);
      expect(fixture.world.launchState()).toBe('closed');

      const restarted = fixture.start();
      await until(() => fixture.rex.processes.length === 2);
      await restarted.runTick();
      await restarted.stop();
      expect(fixture.events).toEqual(['session.exited']);
      expect(fixture.world.parentNotices()).toBe(1);
    } finally {
      fixture.close();
    }
  });

  test('a worker that exited while the Rex stream was disconnected is reported on reconnect', async () => {
    const fixture = setup();
    try {
      const daemon = fixture.start();
      await until(() => fixture.rex.processes.length === 1);
      await sleep(50);
      expect(fixture.events).toEqual([]);
      fixture.setSnapshot(fixture.world.exited);
      fixture.rex.processes[0]?.kill();
      await until(() => fixture.events.includes('session.exited'));
      await daemon.stop();

      expect(fixture.rex.processes.length).toBeGreaterThanOrEqual(2);
      expect(fixture.events).toEqual(['session.exited']);
      expect(fixture.world.parentNotices()).toBe(1);
      expect(fixture.world.launchState()).toBe('closed');
    } finally {
      fixture.close();
    }
  });

  test('a launch closed by another reconciliation is still reported, once', async () => {
    const fixture = setup();
    try {
      const daemon = fixture.start();
      await until(() => fixture.rex.processes.length === 1);
      await daemon.runTick();
      expect(fixture.events).toEqual([]);

      reconcileManagedLaunches(fixture.identity, fixture.world.hostId, {
        inspect: () => fixture.world.exited,
      }).unwrap();
      expect(fixture.world.launchState()).toBe('closed');
      await daemon.runTick();
      await daemon.runTick();
      await daemon.stop();

      expect(fixture.events).toEqual(['session.exited']);
      expect(fixture.world.parentNotices()).toBe(1);
    } finally {
      fixture.close();
    }
  });

  test('a launch closed without exit evidence is not reported as an exit', async () => {
    const fixture = setup();
    try {
      const daemon = fixture.start();
      await until(() => fixture.rex.processes.length === 1);
      fixture.identity
        .databaseConnection()
        .run("UPDATE managed_rex_launches SET state = 'closed'");
      await daemon.runTick();
      await daemon.stop();

      expect(fixture.events).toEqual([]);
      expect(fixture.world.parentNotices()).toBe(0);
    } finally {
      fixture.close();
    }
  });

  test('an observe-only daemon reports nothing and records nothing for a closed launch', async () => {
    const fixture = setup();
    try {
      reconcileManagedLaunches(fixture.identity, fixture.world.hostId, {
        inspect: () => fixture.world.exited,
      }).unwrap();
      const daemon = fixture.start({ observeOnly: true });
      await until(() => fixture.rex.processes.length === 1);
      await daemon.runTick();
      await daemon.stop();

      expect(fixture.events).toEqual([]);
      expect(fixture.world.parentNotices()).toBe(0);
    } finally {
      fixture.close();
    }
  });
});
