import { afterEach, expect, test } from 'bun:test';
import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import { Result } from '@ontrails/core';
import {
  enrollClaudeProjectTarget,
  holdClaudeProjectTarget,
} from '../src/delivery/claude-project-targets.js';
import type { ClaudeProjectSubmit } from '../src/delivery/claude-project.js';
import { deliverNextNotification } from '../src/delivery/session-notifications.js';
import { notifyRequest } from '../src/events/notification-contract.js';
import { notifySession } from '../src/events/subscriptions.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type { IdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { registerTestAgent } from './worker-daemon-fixture.js';

const stores = new Set<IdentityStore>();
afterEach(() => {
  for (const store of stores) {
    store.close();
  }
  stores.clear();
});

const setup = () => {
  const identity = openIdentityStore(':memory:').unwrap();
  stores.add(identity);
  const db = identity.databaseConnection();
  const hostId = identity.ensureHost({ name: 'test' }).unwrap().id;
  const sourceId = registerTestAgent(identity, hostId).id;
  const inbox = new InboxStore(identity);
  const enroll = (expectedGeneration: number) =>
    enrollClaudeProjectTarget(identity, {
      expectedGeneration,
      hostId,
      nativeSessionId: 'session_0000000000000000000001',
      operatorReference: 'test/notify',
      projectId: 'chan_review',
      role: 'thread',
      threadId: 'cmsg_review',
    }).unwrap();
  const target = enroll(0);
  const targetId = target.conversationId;
  const call = (input: unknown) =>
    notifySession(
      identity,
      { DISPATCH_HOST_ID: hostId },
      notifyRequest.parse(input)
    ).unwrap();
  const complete = (subscriptionId = 'watch') =>
    call({
      action: 'complete',
      links: ['https://linear.app/outfitter/issue/DIS-210'],
      operationKey: 'reviewed',
      result: 'The review passed.',
      sourceId,
      subscriptionId,
    });
  const subscribe = (subscriptionId = 'watch') =>
    call({
      action: 'subscribe',
      confirm: true,
      name: 'Review',
      sourceId,
      subscriptionId,
      targetId,
    });
  const show = (subscriptionId = 'watch') =>
    call({ action: 'show', subscriptionId }).latest?.delivery;
  subscribe();
  complete();
  const options = {
    approvedSenderActorIds: new Set([sourceId]),
    claudePath: '/synthetic/claude',
    hostId,
    identity,
    inbox,
    notifyThreadIds: new Set([targetId]),
  };
  const send = (submit: ClaudeProjectSubmit) =>
    deliverNextNotification({ ...options, submit });
  return {
    complete,
    db,
    enroll,
    identity,
    inbox,
    options,
    send,
    show,
    subscribe,
    target,
  };
};

test('an unknown outcome stays held across repeated keys, competing workers and overlapping subscriptions', async () => {
  const { complete, db, send, show, subscribe } = setup();
  subscribe('second');
  complete('second');
  const calls: string[] = [];
  const submit: ClaudeProjectSubmit = (input) => {
    calls.push(input.message);
    expect(show()?.status).toBe('submitting');
    return Promise.resolve(Result.ok({ status: 'unknown' } as const));
  };
  await Promise.all([send(submit), send(submit)]);
  await send(submit);
  const receipt = show();
  expect(receipt?.status).toBe('unknown');
  expect(receipt?.attemptId).toBeTruthy();
  expect(show('second')).toEqual(receipt);
  expect(complete().latest?.delivery).toEqual(receipt);
  await send(submit);
  expect(calls).toHaveLength(1);
  expect(db.query('SELECT id FROM inbox_messages').all()).toHaveLength(1);
  expect(db.query('SELECT id FROM inbox_delivery_attempts').all()).toHaveLength(
    1
  );
});

for (const change of ['relink', 'hold']) {
  test(`a ${change} after capture holds delivery without admitting a message`, async () => {
    const { db, enroll, identity, send, show, target } = setup();
    if (change === 'relink') {
      expect(enroll(1).bindingGeneration).toBe(2);
    } else {
      holdClaudeProjectTarget(identity, target).unwrap();
    }
    let called = false;
    await send(() => {
      called = true;
      return Promise.resolve(Result.ok({ status: 'unknown' } as const));
    });
    expect(called).toBe(false);
    expect(show()).toEqual({
      attemptId: null,
      messageId: null,
      status: 'held',
    });
    expect(db.query('SELECT id FROM inbox_messages').all()).toEqual([]);
  });
}

test('each side needs an exact host allowlist match before admission', async () => {
  const { options, db, show } = setup();
  let called = false;
  const submit: ClaudeProjectSubmit = () => {
    called = true;
    return Promise.resolve(Result.ok({ status: 'unknown' } as const));
  };
  await deliverNextNotification({
    ...options,
    approvedSenderActorIds: new Set(),
    submit,
  });
  await deliverNextNotification({
    ...options,
    notifyThreadIds: new Set(['*']),
    submit,
  });
  await deliverNextNotification({ ...options, hostId: 'other-host', submit });
  expect(called).toBe(false);
  expect(show()?.status).toBe('pending');
  expect(db.query('SELECT id FROM inbox_messages').all()).toEqual([]);
});

test('a failed reservation rolls back admission and can resume before any provider I/O', async () => {
  const { db, send, show } = setup();
  db.exec(
    "CREATE TEMP TRIGGER fail_attempt BEFORE INSERT ON inbox_delivery_attempts BEGIN SELECT RAISE(ABORT,'synthetic interrupted write'); END"
  );
  let count = 0;
  const submit: ClaudeProjectSubmit = () => {
    count += 1;
    return Promise.resolve(Result.ok({ status: 'unknown' } as const));
  };
  await expect(send(submit)).rejects.toThrow();
  expect(db.query('SELECT id FROM inbox_messages').all()).toEqual([]);
  expect(count).toBe(0);
  db.exec('DROP TRIGGER fail_attempt');
  await send(submit);
  expect(count).toBe(1);
  expect(show()?.status).toBe('unknown');
});

test('lost result after submission holds the existing attempt on recovery', async () => {
  const { db, send, show } = setup();
  db.exec(
    "CREATE TEMP TRIGGER lose_result BEFORE UPDATE OF status ON inbox_delivery_attempts WHEN OLD.status='submitting' BEGIN SELECT RAISE(ABORT,'synthetic write loss'); END"
  );
  let count = 0;
  const submit: ClaudeProjectSubmit = ({ nativeSessionId }) => {
    count += 1;
    return Promise.resolve(
      Result.ok({ nativeSessionId, status: 'accepted_pending' } as const)
    );
  };
  await expect(send(submit)).rejects.toThrow();
  expect(show()?.status).toBe('submitting');
  db.exec('DROP TRIGGER lose_result');
  await send(submit);
  expect(count).toBe(1);
  expect(show()?.status).toBe('submitting');
});

test('a malformed firing is held without blocking another approved event', async () => {
  const { db, send, subscribe, complete, show } = setup();
  db.run(
    "UPDATE session_firings SET payload='broken' WHERE subscription_id='watch'"
  );
  subscribe('second');
  complete('second');
  let count = 0;
  const submit: ClaudeProjectSubmit = () => {
    count += 1;
    return Promise.resolve(Result.ok({ status: 'unknown' } as const));
  };
  await send(submit);
  expect(count).toBe(0);
  expect(
    db
      .query('SELECT phase FROM session_deliveries ORDER BY firing LIMIT 1')
      .get()
  ).toEqual({ phase: 'held' });
  await send(submit);
  expect(count).toBe(1);
  expect(show('second')?.status).toBe('unknown');
});

test('an observing worker and a worker without a configured path leave the firing pending', async () => {
  const { options, show } = setup();
  let calls = 0;
  const submitClaudeProject: ClaudeProjectSubmit = () => {
    calls += 1;
    return Promise.resolve(Result.ok({ status: 'unknown' } as const));
  };
  for (const config of [{ observeOnly: true }, { claudePath: undefined }]) {
    const worker = startWorkerDaemon({
      ...options,
      ...config,
      hookStateDir: '/nonexistent/synthetic-dispatch-hooks',
      pollIntervalMs: 0,
      startRexEventStream: false,
      submitClaudeProject,
    });
    try {
      await worker.runTick();
    } finally {
      await worker.stop();
    }
  }
  expect(show()?.status).toBe('pending');
  expect(calls).toBe(0);
});

test('a local-only firing from before delivery support stays local', async () => {
  const { db, send, show } = setup();
  db.run('DROP TABLE session_deliveries');
  expect(show()).toBeNull();
  let calls = 0;
  await send(() => {
    calls += 1;
    return Promise.resolve(Result.ok({ status: 'unknown' } as const));
  });
  expect(calls).toBe(0);
});
