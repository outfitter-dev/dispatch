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
  const exitBlocks: (string | null)[] = [];
  let snapshot: ManagedRexSnapshot = world.running;
  let inspections = 0;
  let failInspections = 0;
  let clockOffsetMs = 0;
  const start = (overrides: Partial<WorkerDaemonOptions> = {}) =>
    startWorkerDaemon({
      clock: () => new Date(Date.now() + clockOffsetMs),
      hookStateDir: join(stateDir, 'hooks'),
      hostId: world.hostId,
      identity,
      onLifecycleEvent: (event) => {
        events.push(event.kind);
        if (event.kind === 'session.exited') {
          exitBlocks.push(event.blockId);
        }
      },
      pollIntervalMs: 0,
      reconcileClient: {
        inspect: () => {
          inspections += 1;
          if (failInspections > 0) {
            failInspections -= 1;
            throw new Error('Rex command did not complete successfully');
          }
          return snapshot;
        },
      },
      rexServer: world.workspace.server,
      spawnRexEvents: rex.spawn,
      ...overrides,
    });
  return {
    advanceClock: (ms: number): void => {
      clockOffsetMs += ms;
    },
    close: (): void => {
      identity.close();
      rmSync(stateDir, { force: true, recursive: true });
    },
    countInspection: (): void => {
      inspections += 1;
    },
    events,
    exitBlocks,
    failNextInspection: (): void => {
      failInspections = 1;
    },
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

  test('a worker that exited before the new stream was listening is reported at its first event', async () => {
    const fixture = setup();
    try {
      const daemon = fixture.start();
      await until(() => fixture.inspections() === 1);
      await sleep(50);
      expect(fixture.events).toEqual([]);

      // The process ended after the inventory and before Rex sent events here,
      // so no event tells of it. An unrelated event shows the stream is live.
      fixture.setSnapshot(fixture.world.exited);
      fixture.rex.processes[0]?.line({ payload: {}, type: 'client_joined' });
      await until(() => fixture.events.includes('session.exited'));
      expect(fixture.events).toEqual(['session.exited']);
      expect(fixture.world.parentNotices()).toBe(1);

      // The inventory is repeated once for a connection, not for every event.
      const afterFirstEvent = fixture.inspections();
      fixture.rex.processes[0]?.line({ payload: {}, type: 'client_joined' });
      await sleep(50);
      expect(fixture.inspections()).toBe(afterFirstEvent);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('an inventory that could not inspect a launch is taken again on a later tick', async () => {
    const fixture = setup();
    try {
      fixture.setSnapshot(fixture.world.exited);
      fixture.failNextInspection();
      const daemon = fixture.start();
      await until(() => fixture.inspections() === 1);
      await daemon.runTick();
      expect(fixture.events).toEqual([]);
      expect(fixture.inspections()).toBe(1);

      fixture.advanceClock(5000);
      await daemon.runTick();
      expect(fixture.events).toEqual(['session.exited']);
      expect(fixture.world.parentNotices()).toBe(1);

      // A complete inventory is not repeated.
      const settled = fixture.inspections();
      fixture.advanceClock(120_000);
      await daemon.runTick();
      expect(fixture.inspections()).toBe(settled);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('an inventory that never completes is retried a bounded number of times', async () => {
    const fixture = setup();
    try {
      const daemon = fixture.start({
        reconcileClient: {
          inspect: () => {
            fixture.countInspection();
            throw new Error('Rex command did not complete successfully');
          },
        },
      });
      await until(() => fixture.inspections() === 1);
      for (let tick = 0; tick < 12; tick += 1) {
        fixture.advanceClock(120_000);
        await daemon.runTick();
      }
      expect(fixture.inspections()).toBe(6);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('a delayed exit report names the block that closed, not its replacement', async () => {
    const fixture = setup();
    try {
      const daemon = fixture.start();
      await until(() => fixture.rex.processes.length === 1);
      await daemon.runTick();
      reconcileManagedLaunches(fixture.identity, fixture.world.hostId, {
        inspect: () => fixture.world.exited,
      }).unwrap();
      // The agent is running again in another block before the report is made.
      fixture.identity
        .databaseConnection()
        .run(
          "UPDATE runtime_bindings SET rex_block_id = 'block:replacement', ended_at = NULL WHERE conversation_id = ?",
          [fixture.world.child.canonicalConversationId]
        );
      await daemon.runTick();
      await daemon.stop();

      expect(fixture.events).toEqual(['session.exited']);
      expect(fixture.exitBlocks).toEqual(['block:child']);
    } finally {
      fixture.close();
    }
  });
});
