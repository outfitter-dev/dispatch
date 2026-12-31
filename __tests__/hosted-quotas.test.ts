import { expect, test } from 'bun:test';

import {
  caller,
  recipient,
  relayFixture,
  station,
} from './hosted-relay-fixture.js';

test('a saturated grant cannot monopolize the tenant, disrupt retries or prevent settlement', () => {
  const f = relayFixture();
  try {
    const first = f.request('first');
    for (let i = 1; i < 32; i += 1) {
      f.request(`full-${i}`);
    }
    expect(() => f.request('new')).toThrow('mailbox_full');
    expect(f.request('first')).toEqual(first);
    const sibling = f.request('new', 'sibling');
    expect(sibling.id).not.toBe(first.id);
    f.mailbox.reserve(station, first.id, recipient);
    f.mailbox.recordReceipt(station, first.id, {
      localMessageId: 'local',
      receiptReference: 'attempt',
      state: 'accepted',
    });
    expect(f.request('new').target).toEqual(recipient);
    expect(f.mailbox.pending(station, 100)).toHaveLength(33);
    expect(
      f.mailbox.recordReply(station, first.id, {
        body: 'answer',
        localReplyId: 'reply',
        replyToLocalMessageId: 'local',
      }).reply?.body
    ).toBe('answer');
  } finally {
    f.database.close();
  }
});

test('tenant depth prevents a flood across grants and releases on TTL without reopening old operations', () => {
  const f = relayFixture();
  try {
    for (let i = 0; i < 128; i += 1) {
      f.request(`item-${i}`, `grant-${i % 4}`);
    }
    expect(() => f.request('over', 'fifth')).toThrow('mailbox_full');
    const other = f.mailbox.admit({ ...caller, tenantId: 'other' }, 'cap', {
      body: 'ok',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      operationKey: 'independent',
      targetId: recipient.id,
    });
    expect(other.body).toBe('ok');
    f.advance(10_000);
    expect(f.request('over', 'fifth').id).toBeTruthy();
    expect(f.mailbox.pending(station, 100)).toHaveLength(1);
  } finally {
    f.database.close();
  }
});

test('pending byte budgets include UTF-8 and leave capacity for a different grant', () => {
  const f = relayFixture();
  try {
    const send = (index: number) =>
      f.mailbox.admit(caller, 'cap', {
        body: '€'.repeat(16_384),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        operationKey: `large-${index}`,
        targetId: recipient.id,
      });
    const first = send(1);
    for (let i = 2; i <= 5; i += 1) {
      send(i);
    }
    expect(() => send(6)).toThrow('mailbox_full');
    expect(f.request('one', 'sibling').id).toBeTruthy();
    f.mailbox.reject(station, first.id, 'authority_denied');
    expect(send(6).body).toHaveLength(16_384);
  } finally {
    f.database.close();
  }
});

test('bounded concurrent waits release on abort, preserve direct inspection and isolate siblings', async () => {
  const f = relayFixture();
  const controller = new AbortController();
  const { id } = f.request('active');
  const other = f.request('other', 'sibling');
  const wait = () => f.mailbox.wait(caller, 'cap', id, 1000, controller.signal);
  const active = Promise.allSettled(Array.from({ length: 4 }, wait));
  try {
    await expect(wait()).rejects.toThrow('wait_limit');
    expect(f.mailbox.inspect(caller, 'cap', id).id).toBe(id);
    const immediate = await f.mailbox.wait(caller, 'cap', id, 0);
    expect(immediate.timedOut).toBe(true);
    const sibling = await f.mailbox.wait(
      { ...caller, grantId: 'sibling' },
      'cap',
      other.id,
      1
    );
    expect(sibling.timedOut).toBe(true);
    controller.abort();
    const stopped = await active;
    expect(stopped.every((item) => item.status === 'rejected')).toBe(true);
    const next = await f.mailbox.wait(caller, 'cap', id, 1);
    expect(next.timedOut).toBe(true);
  } finally {
    controller.abort();
    await active;
    f.database.close();
  }
});

test('retained results have a separate budget and release on tombstoning without losing dedupe', () => {
  const f = relayFixture();
  try {
    const first = f.request('retained-0');
    f.mailbox.reject(station, first.id, 'authority_denied');
    for (let i = 1; i < 256; i += 1) {
      const item = f.request(`retained-${i}`);
      f.mailbox.reject(station, item.id, 'authority_denied');
    }
    expect(() => f.request('over')).toThrow('mailbox_full');
    expect(f.request('other', 'sibling').id).toBeTruthy();
    expect(f.request('retained-0').id).toBe(first.id);
    f.advance(86_410_000);
    expect(f.mailbox.purgeExpired()).toBe(100);
    expect(f.request('over').id).toBeTruthy();
    expect(() => f.mailbox.inspect(caller, 'cap', first.id)).toThrow(
      'result_expired'
    );
  } finally {
    f.database.close();
  }
});
