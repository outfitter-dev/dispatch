import { afterEach, expect, test } from 'bun:test';
import { executeTrail } from '@ontrails/core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  enrollClaudeProjectTarget,
  holdClaudeProjectTarget,
} from '../src/delivery/claude-project-targets.js';
import { subscriptionSchema } from '../src/events/notification-contract.js';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { sessionNotify } from '../src/trails/session-notify.js';
import { operatorPermit } from './operator-permit-fixture.js';
import { registerTestAgent } from './worker-daemon-fixture.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-notify-'));
  const path = join(dir, 'test.db');
  let identity = openIdentityStore(path).unwrap();
  cleanups.push(() => {
    identity.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const hostId = identity.ensureHost({ name: 'test' }).unwrap().id;
  const sourceId = registerTestAgent(identity, hostId).id;
  const target = enrollClaudeProjectTarget(identity, {
    expectedGeneration: 0,
    hostId,
    nativeSessionId: 'session_0000000000000000000001',
    operatorReference: 'local fixture',
    projectId: 'chan_project',
    role: 'thread',
    threadId: 'cmsg_thread',
  }).unwrap();
  const subscriptionId = 'review-1';
  const subscribe = {
    action: 'subscribe',
    confirm: true,
    name: 'Review',
    sourceId,
    subscriptionId,
    targetId: target.conversationId,
  } as const;
  const complete = {
    action: 'complete',
    links: ['https://github.com/example/project/pull/25'],
    operationKey: 'pass-1',
    result: 'All tests passed.',
    sourceId,
    subscriptionId,
  } as const;
  const call = (input: Record<string, unknown>) =>
    executeTrail(sessionNotify, input, {
      ctx: { env: { DISPATCH_HOST_ID: hostId }, permit: operatorPermit },
      resources: { [identityStoreResource.id]: identity },
    });
  return {
    complete,
    identity,
    notify: async (input: Record<string, unknown>) => {
      const response = await call(input);
      return subscriptionSchema.parse(response.unwrap());
    },
    refused: async (input: Record<string, unknown>) => {
      const response = await call(input);
      return response.isErr();
    },
    reopen: () => {
      identity.close();
      identity = openIdentityStore(path).unwrap();
    },
    subscribe,
    subscriptionId,
    target,
  };
};

test('explicit completion persists once across a restart and never rearms a one-shot subscription', async () => {
  const { notify, refused, subscribe, complete, reopen, subscriptionId } =
    fixture();
  const created = await notify(subscribe);
  expect(created).toMatchObject({
    fireCount: 0,
    latest: null,
    state: 'active',
  });
  const fired = await notify(complete);
  expect(fired).toMatchObject({
    fireCount: 1,
    latest: {
      links: complete.links,
      result: complete.result,
      signal: 'session.completed',
    },
    state: 'fired',
  });
  reopen();
  expect(await notify({ action: 'show', subscriptionId })).toEqual(fired);
  expect(await notify(complete)).toEqual(fired);
  expect(await notify(subscribe)).toEqual(fired);
  expect(await refused({ ...complete, result: 'Changed.' })).toBe(true);
  expect(await refused({ ...complete, operationKey: 'another' })).toBe(true);
  expect(await refused({ ...subscribe, name: 'Different' })).toBe(true);
});

test('a repeated subscription fires on distinct completion keys until cancellation', async () => {
  const { notify, refused, subscribe, complete, subscriptionId } = fixture();
  await notify({ ...subscribe, repeat: true });
  const first = await notify(complete);
  expect(await notify(complete)).toEqual(first);
  const second = await notify({ ...complete, operationKey: 'pass-2' });
  expect(second).toMatchObject({ fireCount: 2, state: 'active' });
  expect(second.latest?.correlationId).not.toBe(first.latest?.correlationId);
  const cancelled = await notify({ action: 'cancel', subscriptionId });
  expect(cancelled).toMatchObject({ fireCount: 2, state: 'cancelled' });
  expect(await refused({ ...complete, operationKey: 'pass-3' })).toBe(true);
  expect(await notify({ action: 'show', subscriptionId })).toEqual(cancelled);
});

test('subscription requires confirmation, a local session and a separately enrolled active route', async () => {
  const { notify, refused, subscribe, identity, target, complete } = fixture();
  const other = identity.ensureHost({ name: 'other' }).unwrap();
  const foreign = registerTestAgent(identity, other.id);
  for (const changes of [
    { confirm: false },
    { sourceId: foreign.id },
    { targetId: subscribe.sourceId },
    { targetId: foreign.id },
    { signals: [] },
    { signals: ['session.working'] },
    { name: 'see https://example.com/?key=private' },
  ]) {
    expect(await refused({ ...subscribe, ...changes })).toBe(true);
  }
  await notify(subscribe);
  expect(await refused({ ...complete, sourceId: foreign.id })).toBe(true);
  holdClaudeProjectTarget(identity, target).unwrap();
  expect(await refused({ ...subscribe, subscriptionId: 'held' })).toBe(true);
});

test('completion accepts a short result and direct issue or PR links only', async () => {
  const { notify, refused, subscribe, complete, subscriptionId } = fixture();
  await notify(subscribe);
  for (const changes of [
    { result: 'Token=synthetic-secret' },
    { result: 'example.invalid/view?sig=synthetic' },
    { result: 'The access_token=synthetic was used.' },
    { result: 'Service key xoxb-12345678-12345678' },
    { result: 'Please reply with an ACK.' },
    { result: 'Confirm receipt.' },
    { links: ['https://github.com/../project/pull/25'] },
    { result: 'line one\nline two' },
    { result: 'x'.repeat(2000) },
    { result: 'See https://example.org/keyed?a=secret' },
    { links: ['https://github.com/example/project/pull/25?key=test'] },
    { links: ['https://user@example.org/'] },
    { links: ['https://example.org'] },
  ]) {
    expect(await refused({ ...complete, ...changes })).toBe(true);
  }
  const status = await notify({ action: 'show', subscriptionId });
  expect(status.fireCount).toBe(0);
});

test('a run-scoped completion needs the exact run even on the correct session', async () => {
  const { notify, refused, subscribe, complete } = fixture();
  await notify({ ...subscribe, runId: 'release/review 1' });
  expect(await refused(complete)).toBe(true);
  expect(await refused({ ...complete, runId: 'other-run' })).toBe(true);
  const fired = await notify({ ...complete, runId: 'release/review 1' });
  expect(fired).toMatchObject({
    fireCount: 1,
    runId: 'release/review 1',
    state: 'fired',
  });
});

test('dry-run cannot persist a completion or arm a later delivery', async () => {
  const { identity, subscribe, notify, refused, complete, subscriptionId } =
    fixture();
  const preview = (input: Record<string, unknown>) =>
    executeTrail(sessionNotify, input, {
      ctx: { permit: operatorPermit },
      dryRun: true,
      resources: { [identityStoreResource.id]: identity },
    });
  const unchanged = await preview(subscribe);
  expect(unchanged.isErr()).toBe(true);
  expect(await refused({ action: 'show', subscriptionId })).toBe(true);
  const active = await notify(subscribe);
  const simulated = await preview(complete);
  expect(simulated.isErr()).toBe(true);
  expect(await notify({ action: 'show', subscriptionId })).toEqual(active);
});
