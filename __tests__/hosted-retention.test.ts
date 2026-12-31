import { expect, test } from 'bun:test';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import { openHostQueue } from '../src/hosted/host-queue.js';
import {
  caller,
  origin,
  recipient,
  relayFixture,
  station,
} from './hosted-relay-fixture.js';

const day = 86_400_000;
const cap = 'cap';
const admission = {
  localMessageId: 'local',
  reference: 'sensitive-admission-reference',
  state: 'admitted' as const,
};

test('expiry scrubs both gateway copies, fences late results and preserves scoped ownership across restart', async () => {
  const f = relayFixture();
  try {
    const { mailbox, database } = f;
    const item = f.request('one');
    const { id } = item;
    const input = {
      body: item.body,
      expiresAt: item.expiresAt,
      operationKey: 'one',
      targetId: recipient.id,
    };
    const q = openHostQueue(database, station, f.now);
    q.enqueue(mailbox.pending(station, 100));
    q.ack(q.claim(), 1, id, admission);
    mailbox.reserve(station, id, recipient);
    mailbox.claimSubmission(station, id, 'first');
    const reply = {
      body: 'sensitive-return',
      localReplyId: 'answer',
      replyToLocalMessageId: 'local',
    };
    const receipt = {
      localMessageId: 'local',
      receiptReference: 'sensitive-receipt',
      state: 'accepted' as const,
    };
    mailbox.recordReceipt(station, id, receipt);
    mailbox.recordReply(station, id, reply);
    f.advance(10_000);
    expect(mailbox.inspect(caller, cap, id).reply).toEqual(reply);
    expect(mailbox.purgeExpired()).toBe(0);
    f.advance(day);
    expect(() => mailbox.inspect(caller, cap, id)).toThrow('result_expired');
    expect(q.events(id)).toEqual({
      events: [],
      status: 'cursor_expired',
      watermark: 1,
    });
    expect(mailbox.purgeExpired()).toBe(1);
    expect(mailbox.purgeExpired()).toBe(0);
    for (const table of ['hosted_correspondence', 'hosted_host_deliveries']) {
      const stored = JSON.stringify(
        database.query(`SELECT * FROM ${table}`).all()
      );
      expect(stored).not.toContain('private-one');
      expect(stored).not.toContain('sensitive-');
      expect(stored).toContain(id);
    }
    expect(
      database.query('SELECT claimant FROM hosted_correspondence_claims').all()
    ).toEqual([{ claimant: 'first' }]);
    expect(() => q.envelope(id)).toThrow('result_expired');
    const reopened = createHostedCorrespondence({
      database,
      resolveSender: () => origin,
      resolveTarget: () => recipient,
    });
    expect(() => reopened.admit(caller, cap, input)).toThrow('result_expired');
    expect(() =>
      reopened.admit(caller, cap, { ...input, body: 'edited' })
    ).toThrow('operation_conflict');
    expect(() =>
      reopened.inspect({ ...caller, grantId: 'sibling' }, cap, id)
    ).toThrow('operation_unavailable');
    expect(() =>
      reopened.reserve({ ...station, incarnation: 'copy' }, id, recipient)
    ).toThrow('operation_unavailable');
    await expect(reopened.wait(caller, cap, id, 0)).rejects.toThrow(
      'result_expired'
    );
    expect(reopened.claimSubmission(station, id, 'copy')).toEqual({
      claimed: false,
      expiration: 'spent',
      providerReceipt: null,
    });
    expect(() => reopened.recoverReservation(station, id, recipient)).toThrow(
      'result_expired'
    );
    expect(() => reopened.recordReceipt(station, id, receipt)).toThrow(
      'result_expired'
    );
    expect(() => reopened.recordReply(station, id, reply)).toThrow(
      'result_expired'
    );
    const fresh = f.request('fresh');
    mailbox.reserve(station, fresh.id, recipient);
    expect(() => mailbox.recordReceipt(station, fresh.id, receipt)).toThrow(
      'receipt_conflict'
    );
    mailbox.recordReceipt(station, fresh.id, {
      ...receipt,
      localMessageId: 'new',
    });
    expect(() =>
      mailbox.recordReply(station, fresh.id, {
        ...reply,
        replyToLocalMessageId: 'new',
      })
    ).toThrow('reply_conflict');
  } finally {
    f.database.close();
  }
});

test('a failed queue purge rolls back the mailbox tombstone and retries safely', () => {
  const f = relayFixture();
  try {
    const { mailbox, database } = f;
    f.request('rollback');
    const queue = openHostQueue(database, station);
    queue.enqueue(mailbox.pending(station, 100));
    f.advance(day + 10_000);
    database.run(
      "CREATE TRIGGER stop_purge BEFORE UPDATE ON hosted_host_deliveries BEGIN SELECT RAISE(ABORT, 'disk'); END"
    );
    expect(() => mailbox.purgeExpired()).toThrow('disk');
    expect(
      JSON.stringify(
        database.query('SELECT receipt FROM hosted_correspondence').get()
      )
    ).toContain('private-rollback');
    database.run('DROP TRIGGER stop_purge');
    expect(mailbox.purgeExpired()).toBe(1);
    expect(queue.next()).toBeNull();
    expect(queue.current().cursor).toBe(1);
  } finally {
    f.database.close();
  }
});

test('a host replay skips only known tombstones, resets an expired cursor and never revives a purged admission', () => {
  const f = relayFixture();
  try {
    const { mailbox, database } = f;
    const queue = openHostQueue(database, station);
    const first = f.request('old');
    for (let i = 1; i <= 100; i += 1) {
      f.request(`old-${i}`, `grant-${i % 5}`);
    }
    queue.enqueue(mailbox.pending(station, 100));
    queue.enqueue(mailbox.pending(station, 100, queue.lastOperationId()));
    const oldGeneration = queue.claim();
    f.advance(day + 10_000);
    expect(mailbox.purgeExpired()).toBe(100);
    expect(mailbox.purgeExpired()).toBe(1);
    const fresh = f.request('fresh');
    queue.enqueue(mailbox.pending(station, 100, queue.lastOperationId()));
    expect(() =>
      mailbox.pending({ ...station, tenantId: 'other' }, 100, first.id)
    ).toThrow('operation_unavailable');
    const replay = openHostQueue(database, station);
    const generation = replay.claim();
    replay.rewind();
    expect(replay.next()).toMatchObject({
      operationId: fresh.id,
      sequence: 102,
    });
    expect(() => replay.ack(oldGeneration, 1, first.id, admission)).toThrow(
      'connection_superseded'
    );
    replay.ack(generation, 1, first.id, admission);
    expect(replay.admission(first.id)).toBeNull();
    replay.ack(generation, 102, fresh.id, admission);
    const snapshot = replay.events(first.id);
    expect(snapshot).toEqual({
      events: [{ operationId: fresh.id, sequence: 102, state: 'admitted' }],
      status: 'cursor_expired',
      watermark: 102,
    });
    expect(replay.events(fresh.id)).toEqual({
      events: [],
      status: 'current',
      watermark: 102,
    });
    expect(() =>
      openHostQueue(database, { ...station, incarnation: 'other' }).events(
        first.id
      )
    ).toThrow('operation_unavailable');
    expect(() => replay.events('unknown')).toThrow('operation_unavailable');
    database.run('DELETE FROM hosted_host_deliveries WHERE sequence=50');
    replay.rewind();
    expect(() => replay.next()).toThrow('sequence_gap');
  } finally {
    f.database.close();
  }
});

test('purging a queued item cannot clear a younger slot or invalidate its cursor', () => {
  const f = relayFixture();
  try {
    const q = openHostQueue(f.database, station);
    const one = f.request('younger', 'grant', 45_000);
    const old = f.request('earlier');
    const last = f.request('last', 'grant', 30_000);
    q.enqueue(f.mailbox.pending(station, 100));
    f.advance(day + 10_000);
    expect(f.mailbox.purgeExpired()).toBe(1);
    expect(q.next()?.operationId).toBe(one.id);
    q.ack(q.claim(), 1, one.id, admission);
    expect(q.next()?.operationId).toBe(last.id);
    expect(q.events(old.id).events.map((event) => event.operationId)).toEqual([
      one.id,
      last.id,
    ]);
    expect(q.events(one.id).status).toBe('partial');
  } finally {
    f.database.close();
  }
});

test('an out-of-order expiry after page one does not trap an observer on the first page', () => {
  const f = relayFixture();
  try {
    const q = openHostQueue(f.database, station);
    for (let i = 0; i < 102; i += 1) {
      f.request(`row-${i}`, `grant-${i % 4}`, i === 100 ? 100 : 3000);
    }
    q.enqueue(f.mailbox.pending(station, 100));
    q.enqueue(f.mailbox.pending(station, 100, q.lastOperationId()));
    f.advance(day + 100);
    f.mailbox.purgeExpired();
    const page = q.events();
    expect(page.events).toHaveLength(100);
    expect(page.watermark).toBe(100);
    const after = page.events.at(-1)?.operationId;
    const tail = q.events(after);
    expect(tail.events.map((event) => event.sequence)).toEqual([102]);
    expect(tail.status).toBe('partial');
    expect(tail.watermark).toBe(102);
  } finally {
    f.database.close();
  }
});

test('a backlogged purge never asks a host to re-upload an irreversibly expired result', async () => {
  const f = relayFixture(day * 2);
  try {
    for (let i = 0; i < 101; i += 1) {
      f.request(`row-${i}`, `grant-${i % 4}`);
    }
    const q = openHostQueue(f.database, station);
    q.enqueue(f.mailbox.pending(station, 100));
    q.enqueue(f.mailbox.pending(station, 100, q.lastOperationId()));
    f.advance(day + 10_000);
    const fresh = f.request('fresh');
    const socket = f.connect();
    await socket.resume(true);
    socket.receive({ type: 'ping' });
    const work = socket.frames.filter(
      (frame) => frame.type === 'delivery' || frame.type === 'reconcile'
    );
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({
      envelope: { receipt: { id: fresh.id } },
      type: 'delivery',
    });
    expect(q.current().cursor).toBe(101);
  } finally {
    f.database.close();
  }
});

test('a connected host with a purged in-flight slot reconnects without a late ACK stalling its sibling', async () => {
  const f = relayFixture(day * 2);
  try {
    const first = f.request('silent');
    const stale = f.connect();
    await stale.resume();
    expect(stale.frames[0]).toMatchObject({ sequence: 1, type: 'delivery' });
    f.advance(day + 10_000);
    expect(f.mailbox.purgeExpired()).toBe(1);
    const fresh = f.request('waiting');
    f.relay.notify(station);
    expect(stale.closed).toEqual([1011]);
    const resumed = f.connect();
    await resumed.resume();
    expect(resumed.frames[0]).toMatchObject({
      envelope: { receipt: { id: fresh.id } },
      sequence: 2,
      type: 'delivery',
    });
    stale.receive({
      admission,
      operationId: first.id,
      sequence: 1,
      type: 'admitted',
    });
    const q = openHostQueue(f.database, station);
    expect(q.admission(first.id)).toBeNull();
    expect(q.current().cursor).toBe(1);
    resumed.receive({
      admission,
      operationId: fresh.id,
      sequence: 2,
      type: 'admitted',
    });
    expect(q.current().cursor).toBe(2);
  } finally {
    f.database.close();
  }
});
