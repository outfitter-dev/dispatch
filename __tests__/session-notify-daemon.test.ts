import { afterEach, expect, test } from 'bun:test';
import { executeTrail } from '@ontrails/core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import type { WorkerDaemonHandle } from '../src/daemon/worker-daemon.js';
import { enrollClaudeProjectTarget } from '../src/delivery/claude-project-targets.js';
import { subscriptionSchema } from '../src/events/notification-contract.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import { reconcileManagedLaunches } from '../src/runtime/managed-reconcile.js';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type { IdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { sessionNotify } from '../src/trails/session-notify.js';
import { operatorPermit } from './operator-permit-fixture.js';
import {
  ensureTestWorkspace,
  launchOwnedChild,
  registerTestAgent,
} from './worker-daemon-fixture.js';

const stores = new Set<IdentityStore>();
const daemons = new Set<WorkerDaemonHandle>();
const directories: string[] = [];

afterEach(async () => {
  for (const daemon of daemons) {
    await daemon.stop();
  }
  daemons.clear();
  for (const identity of stores) {
    identity.close();
  }
  stores.clear();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const notify = async (
  identity: IdentityStore,
  input: Record<string, unknown>
) => {
  const result = await executeTrail(sessionNotify, input, {
    ctx: { permit: operatorPermit },
    resources: { [identityStoreResource.id]: identity },
  });
  return subscriptionSchema.parse(result.unwrap());
};

const setup = () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-notify-daemon-'));
  directories.push(directory);
  const path = join(directory, 'identity.db');
  let identity = openIdentityStore(path).unwrap();
  stores.add(identity);
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const source = registerTestAgent(identity, host.id, { provider: 'claude' });
  const target = enrollClaudeProjectTarget(identity, {
    expectedGeneration: 0,
    hostId: host.id,
    nativeSessionId: 'session_0000000000000000000001',
    operatorReference: 'test/notify',
    projectId: 'chan_0000000000000000000001',
    role: 'thread',
    threadId: 'cmsg_00000000000000000000010000000000000000000001',
  }).unwrap();
  const start = (observeOnly = false) => {
    const daemon = startWorkerDaemon({
      hookStateDir: join(directory, 'hooks'),
      hostId: host.id,
      identity,
      observeOnly,
      pollIntervalMs: 0,
      startRexEventStream: false,
    });
    daemons.add(daemon);
    return daemon;
  };
  const record = (
    hookEventName: string,
    metadata: Record<string, string> = {},
    capturedAt = new Date(Date.now() + 1000).toISOString()
  ) =>
    new ObservationStore(identity)
      .recordNativeObservation({
        envelope: {
          captured_at: capturedAt,
          hook_event_name: hookEventName,
          schema_version: 1,
          session_id: source.nativeSessionId,
          source: 'claude',
          ...metadata,
        },
        nativeKey: {
          hostId: host.id,
          nativeConversationId: source.nativeSessionId,
          profileKey: 'default',
          provider: 'claude',
        },
      })
      .unwrap();
  return {
    get identity() {
      return identity;
    },
    record,
    reopen: () => {
      stores.delete(identity);
      identity.close();
      identity = openIdentityStore(path).unwrap();
      stores.add(identity);
    },
    show: () => notify(identity, { action: 'show', subscriptionId: 'watch-1' }),
    source,
    start,
    subscribe: (extra: Record<string, unknown> = {}) =>
      notify(identity, {
        action: 'subscribe',
        confirm: true,
        name: 'Review',
        sourceId: source.id,
        subscriptionId: 'watch-1',
        targetId: target.conversationId,
        ...extra,
      }),
    target,
  };
};

test('a blocking observation fires once and survives a database reopen', async () => {
  const fixture = setup();
  await fixture.subscribe();
  const daemon = fixture.start();
  fixture.record('Notification', { notification_type: 'permission_prompt' });
  await daemon.runTick();
  const fired = await fixture.show();
  expect(fired).toMatchObject({
    fireCount: 1,
    latest: { signal: 'session.blocked' },
    state: 'fired',
  });
  expect(fired.latest?.correlationId).toBeTruthy();
  await daemon.runTick();
  await daemon.stop();
  daemons.delete(daemon);
  fixture.reopen();
  const restarted = fixture.start();
  await restarted.runTick();
  expect(await fixture.show()).toEqual(fired);
});

test('turn boundaries and informational notices require the selected signal', async () => {
  const fixture = setup();
  await fixture.subscribe();
  const daemon = fixture.start();
  fixture.record('UserPromptSubmit');
  fixture.record('Stop');
  fixture.record('Notification', { notification_type: 'agent_completed' });
  await daemon.runTick();
  expect(await fixture.show()).toMatchObject({
    fireCount: 0,
    latest: null,
    state: 'active',
  });
  await fixture.subscribe({
    signals: ['session.turn_stopped'],
    subscriptionId: 'turn-watch',
  });
  fixture.record('UserPromptSubmit');
  fixture.record('Stop');
  await daemon.runTick();
  expect(
    await notify(fixture.identity, {
      action: 'show',
      subscriptionId: 'turn-watch',
    })
  ).toMatchObject({
    fireCount: 1,
    latest: { signal: 'session.turn_stopped' },
    state: 'fired',
  });
});

test('first daemon startup catches post-subscription events without replaying history', async () => {
  const fixture = setup();
  fixture.record(
    'Notification',
    { notification_type: 'permission_prompt' },
    new Date(Date.now() - 1000).toISOString()
  );
  await fixture.subscribe({ repeat: true });
  fixture.record('Notification', { notification_type: 'permission_prompt' });
  const daemon = fixture.start();
  await daemon.runTick();
  expect(await fixture.show()).toMatchObject({
    fireCount: 1,
    latest: { signal: 'session.blocked' },
    state: 'active',
  });
  await daemon.runTick();
  expect(await fixture.show()).toMatchObject({ fireCount: 1 });
});

test('cancellation before an event prevents a pending firing', async () => {
  const fixture = setup();
  await fixture.subscribe();
  const daemon = fixture.start();
  await notify(fixture.identity, {
    action: 'cancel',
    subscriptionId: 'watch-1',
  });
  fixture.record('Notification', { notification_type: 'permission_prompt' });
  await daemon.runTick();
  expect(await fixture.show()).toMatchObject({
    fireCount: 0,
    latest: null,
    state: 'cancelled',
  });
});

test('an observe-only daemon cannot fire a subscription or consume its event', async () => {
  const fixture = setup();
  await fixture.subscribe();
  const observer = fixture.start(true);
  fixture.record('Notification', { notification_type: 'permission_prompt' });
  await observer.runTick();
  expect(await fixture.show()).toMatchObject({ fireCount: 0, state: 'active' });
  await observer.stop();
  daemons.delete(observer);
  const worker = fixture.start();
  await worker.runTick();
  expect(await fixture.show()).toMatchObject({ fireCount: 1, state: 'fired' });
});

test('a managed crash recovered from its launch record fires only once', async () => {
  const fixture = setup();
  const world = launchOwnedChild(fixture.identity);
  await fixture.subscribe({
    sourceId: world.child.canonicalConversationId,
  });
  const daemon = startWorkerDaemon({
    hookStateDir: join(directories.at(-1) ?? '', 'hooks'),
    hostId: world.hostId,
    identity: fixture.identity,
    pollIntervalMs: 0,
    startRexEventStream: false,
  });
  daemons.add(daemon);
  reconcileManagedLaunches(fixture.identity, world.hostId, {
    inspect: () => world.exited,
  }).unwrap();
  await daemon.runTick();
  const fired = await fixture.show();
  expect(fired).toMatchObject({
    fireCount: 1,
    latest: { signal: 'session.exited' },
    state: 'fired',
  });
  await daemon.runTick();
  expect(await fixture.show()).toEqual(fired);
});

test('a closure already recorded when subscribing is history even before the worker reports it', async () => {
  const fixture = setup();
  const world = launchOwnedChild(fixture.identity);
  const original = fixture.start();
  await original.stop();
  daemons.delete(original);
  reconcileManagedLaunches(fixture.identity, world.hostId, {
    inspect: () => world.exited,
  }).unwrap();
  await fixture.subscribe({ sourceId: world.child.canonicalConversationId });
  const restarted = fixture.start();
  await restarted.runTick();
  expect(await fixture.show()).toMatchObject({ fireCount: 0, state: 'active' });
});

test('a failed firing transaction holds the cursor for replay', async () => {
  const fixture = setup();
  await fixture.subscribe({ repeat: true });
  const worker = fixture.start();
  const db = fixture.identity.databaseConnection();
  db.exec(
    "CREATE TEMP TRIGGER fail_once BEFORE INSERT ON session_firings BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END"
  );
  fixture.record('Notification', { notification_type: 'permission_prompt' });
  await expect(worker.runTick()).rejects.toThrow('synthetic failure');
  expect(await fixture.show()).toMatchObject({ fireCount: 0 });
  db.exec('DROP TRIGGER fail_once');
  await worker.runTick();
  expect(await fixture.show()).toMatchObject({ fireCount: 1 });
});

const managedRuns = (fixture: ReturnType<typeof setup>) => {
  const { identity, source } = fixture;
  const workspace = ensureTestWorkspace(identity);
  const { hostId } = workspace;
  const launch = (generation: number) =>
    launchManagedAgent(
      identity,
      {
        canonicalConversationId: source.id,
        confirm: true,
        cwd: '/tmp/dispatch-test',
        expectedGeneration: generation - 1,
        hostId,
        idempotencyKey: `release/review ${generation}`,
        nativeSessionId: source.nativeSessionId,
        operatorReference: 'test-operator',
        profileKey: 'default',
        provider: 'claude',
        workspace,
      },
      {
        launch: () => ({
          blockId: `block:review-${generation}`,
          processGeneration: `process-${generation}`,
          processPid: 123 + generation,
          windowId: 'window:review',
        }),
        verify: () => true,
      }
    ).unwrap();
  const close = () =>
    reconcileManagedLaunches(identity, hostId, {
      inspect: () => ({
        blocks: [],
        complete: true,
        instanceId: workspace.instanceId,
        server: workspace.server,
        sessions: [],
      }),
    }).unwrap();

  return { close, launch };
};

test.each(['before', 'after'])(
  'SessionEnd at rebind cannot consume the next run when the old exit is reported %s rebind',
  async (report) => {
    const fixture = setup();
    const { close, launch } = managedRuns(fixture);
    await fixture.subscribe({ repeat: true });
    await fixture.subscribe({
      runId: 'release/review 2',
      subscriptionId: 'next-run',
    });
    const nextRun = () =>
      notify(fixture.identity, { action: 'show', subscriptionId: 'next-run' });
    const worker = fixture.start();
    launch(1);
    close();
    if (report === 'before') {
      await worker.runTick();
    }
    launch(2);
    const binding = fixture.identity
      .databaseConnection()
      .query<{ bound_at: string }, [string]>(
        'SELECT bound_at FROM runtime_bindings WHERE conversation_id=? AND generation=2'
      )
      .get(fixture.source.id);
    if (!binding) {
      throw new Error('Missing replacement binding');
    }
    await worker.runTick();
    expect(await fixture.show()).toMatchObject({ fireCount: 1 });
    fixture.record('SessionEnd', {}, binding.bound_at);
    await worker.runTick();
    expect(await nextRun()).toMatchObject({ fireCount: 0, state: 'active' });
    expect(await fixture.show()).toMatchObject({ fireCount: 1 });
    fixture.record(
      'SessionEnd',
      {},
      new Date(Date.parse(binding.bound_at) + 1).toISOString()
    );
    await worker.runTick();
    expect(await nextRun()).toMatchObject({ fireCount: 1, state: 'fired' });
    expect(await fixture.show()).toMatchObject({ fireCount: 2 });
    close();
    await worker.runTick();
    expect(await fixture.show()).toMatchObject({ fireCount: 2 });
  }
);

test('SessionEnd captured after exit reporting keeps the managed identity across restart', async () => {
  const fixture = setup();
  const { close, launch } = managedRuns(fixture);
  await fixture.subscribe({ repeat: true });
  const worker = fixture.start();
  launch(1);
  close();
  await worker.runTick();
  const reported = await fixture.show();
  expect(reported).toMatchObject({ fireCount: 1, state: 'active' });
  await worker.stop();
  daemons.delete(worker);
  fixture.reopen();
  await fixture.subscribe({ subscriptionId: 'after-report' });
  // The hook is captured later, while the same binding still owns this session.
  fixture.record('SessionEnd', {}, new Date(Date.now() + 1).toISOString());
  const restarted = fixture.start();
  await restarted.runTick();
  const recent = () =>
    notify(fixture.identity, {
      action: 'show',
      subscriptionId: 'after-report',
    });
  expect(await recent()).toMatchObject({ fireCount: 0, state: 'active' });
  expect(await fixture.show()).toEqual(reported);
  const replacement = managedRuns(fixture);
  replacement.launch(2);
  replacement.close();
  await restarted.runTick();
  expect(await recent()).toMatchObject({ fireCount: 1, state: 'fired' });
  expect(await fixture.show()).toMatchObject({ fireCount: 2 });
});

test('SessionEnd and reconciliation share one exit per managed launch in either order', async () => {
  const fixture = setup();
  const { close, launch } = managedRuns(fixture);
  await fixture.subscribe({ repeat: true });
  const worker = fixture.start();
  for (const generation of [1, 2]) {
    launch(generation);
    const capturedAt = new Date().toISOString();
    const hook = () => fixture.record('SessionEnd', {}, capturedAt);
    const [first, second] =
      generation === 1 ? ([hook, close] as const) : ([close, hook] as const);
    first();
    await worker.runTick();
    const fired = await fixture.show();
    expect(fired.fireCount).toBe(generation);
    second();
    await worker.runTick();
    expect(await fixture.show()).toEqual(fired);
  }
});

test('unmanaged SessionEnd observations keep distinct identities', async () => {
  const fixture = setup();
  await fixture.subscribe({ repeat: true });
  const worker = fixture.start();
  fixture.record('SessionEnd');
  fixture.record('SessionEnd');
  await worker.runTick();
  expect(await fixture.show()).toMatchObject({ fireCount: 2 });
});
