import { expect, test } from 'bun:test';
import { hostIntentDigest } from '../src/hosted/host-queue.js';
import { setup } from './local-correspondence-fixture.js';

import { relayFixture, station } from './hosted-relay-fixture.js';

for (const reason of ['revoked', 'expired']) {
  test(`a queued ${reason} grant recovers without disclosing the envelope or blocking a sibling`, async () => {
    const f = relayFixture();
    try {
      const one = f.request('first', 'one', 1000);
      const sibling = f.request('later', 'two');
      const before = f.connect();
      await before.resume();
      expect(before.frames[0]?.type).toBe('delivery');
      before.connection.close();
      if (reason === 'revoked') {
        f.blocked.add('one');
      } else {
        f.advance(1000);
      }
      const after = f.connect();
      await after.resume();
      const frame = after.frames.shift();
      expect(frame).toMatchObject({
        operationId: one.id,
        sequence: 1,
        type: 'reconcile',
      });
      expect(JSON.stringify(frame)).not.toContain('private-first');
      expect(frame).not.toHaveProperty('envelope');
      after.receive({
        admission: null,
        operationId: one.id,
        sequence: 1,
        type: 'admitted',
      });
      expect(after.frames.at(-1)).toMatchObject({
        envelope: { receipt: { id: sibling.id } },
        sequence: 2,
        type: 'delivery',
      });
      expect(after.closed).toEqual([]);
      after.connection.close();
      const replay = f.connect();
      await replay.resume(true);
      expect(replay.frames[0]?.type).toBe('reconcile');
      expect(JSON.stringify(replay.frames)).not.toContain('private-first');
    } finally {
      f.database.close();
    }
  });
}

test('a revocation between two acknowledgments does not release the next body', async () => {
  const f = relayFixture();
  try {
    const first = f.request('a', 'first');
    const second = f.request('b', 'second');
    const socket = f.connect();
    await socket.resume();
    f.blocked.add('second');
    socket.receive({
      admission: {
        localMessageId: 'local',
        reference: 'ref',
        state: 'admitted',
      },
      operationId: first.id,
      sequence: 1,
      type: 'admitted',
    });
    expect(socket.frames.at(-1)).toMatchObject({
      operationId: second.id,
      type: 'reconcile',
    });
    expect(JSON.stringify(socket.frames)).not.toContain('private-b');
  } finally {
    f.database.close();
  }
});

test('closed sockets and invented empty ACKs cannot advance the durable cursor', async () => {
  const f = relayFixture();
  try {
    const first = f.request('one');
    const socket = f.connect();
    await socket.resume();
    socket.connection.close();
    socket.receive({
      admission: {
        localMessageId: 'local',
        reference: 'ref',
        state: 'admitted',
      },
      operationId: first.id,
      sequence: 1,
      type: 'admitted',
    });
    const next = f.connect();
    await next.resume();
    expect(next.frames[0]?.type).toBe('delivery');
    next.receive({
      admission: null,
      operationId: first.id,
      sequence: 1,
      type: 'admitted',
    });
    expect(next.closed).toEqual([1008]);
    f.relay.notify(station);
    const last = f.connect();
    await last.resume();
    expect(last.frames[0]?.type).toBe('delivery');
  } finally {
    f.database.close();
  }
});

test('a host that expires during a streamed request cannot finish a write', async () => {
  const f = relayFixture();
  try {
    const socket = f.connect();
    await socket.resume();
    const data = new ReadableStream<Uint8Array>({
      pull(controller) {
        f.advance(60_000);
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
    });
    const result = await f.relay.fetch(
      new Request(`${f.url}directory`, {
        body: data,
        headers: socket.headers,
        method: 'POST',
      })
    );
    expect(result.status).toBe(401);
    expect(await result.text()).not.toContain('private');
  } finally {
    f.database.close();
  }
});

test('the original host restores a lost result by digest and never submits a new turn', async () => {
  const f = setup();
  try {
    const message = f.request('A');
    const { id } = message.receipt;
    const digest = hostIntentDigest(message);
    const restore = f.backUpRemote();
    const prior = await f.adapter.admit(message);
    await f.adapter.flush();
    const original = f.inspect(id);
    restore();
    f.controls.allowRemote = false;
    f.controls.reserveDenied = true;
    const local = f.reopen();
    expect(await local.reconcile('unknown', digest)).toBeNull();
    await expect(local.reconcile(id, '0'.repeat(64))).rejects.toThrow(
      'operation_conflict'
    );
    expect(await local.reconcile(id, digest)).toEqual(prior);
    await local.flush();
    expect(f.inspect(id).providerReceipt).toEqual(original.providerReceipt);
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    f.close();
  }
});

test('withheld replay acknowledges a known admission even after loss of its cached envelope', async () => {
  const f = setup();
  try {
    const first = f.request('A');
    const { id } = first.receipt;
    const prior = await f.adapter.admit(first);
    f.database.run(
      "UPDATE hosted_local_correspondence SET state='submitting', envelope='{}' WHERE operation_id=?",
      [id]
    );
    f.controls.allowRemote = false;
    f.controls.reserveDenied = true;
    const local = f.reopen();
    await expect(local.reconcile(id, '0'.repeat(64))).rejects.toThrow(
      'operation_conflict'
    );
    expect(await local.reconcile(id, hostIntentDigest(first))).toEqual(prior);
    expect(local.inspect(id)?.lastError).toBe('recovery_pending');
    await local.flush();
    expect(f.controls.authorizationCalls).toBe(0);
    expect(f.controls.nativeCalls).toBe(0);
    expect(f.inspect(id).providerReceipt?.state).toBe('rejected');
    expect(local.inspect(id)?.receiptUploaded).toBe(true);
    f.controls.allowRemote = true;
    f.controls.reserveDenied = false;
    const sibling = f.request('B');
    await local.admit(sibling);
    await local.flush();
    expect(f.inspect(sibling.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    f.close();
  }
});

test('a valid but mismatched cached envelope cannot authorize a new provider attempt', async () => {
  const f = setup();
  try {
    const first = f.request('A');
    await f.adapter.admit(first);
    const other = f.request('B');
    f.database.run(
      'UPDATE hosted_local_correspondence SET envelope=? WHERE operation_id=?',
      [JSON.stringify(other), first.receipt.id]
    );
    await f.adapter.flush();
    expect(f.controls.authorizationCalls).toBe(0);
    expect(f.controls.nativeCalls).toBe(0);
    expect(f.adapter.inspect(first.receipt.id)?.lastError).toBe(
      'recovery_pending'
    );
    expect(f.inspect(first.receipt.id).providerReceipt).toBeNull();
  } finally {
    f.close();
  }
});

test('host recovery after actor revocation returns only the ID, and never authorizes work', async () => {
  const f = relayFixture();
  try {
    const { id, target } = f.request('recovery', 'old');
    f.blocked.add('old');
    const socket = f.connect();
    await socket.resume();
    expect(socket.frames[0]?.type).toBe('reconcile');
    const call = (method: string, input: object) =>
      f.relay.fetch(
        new Request(new URL(method, f.url), {
          body: JSON.stringify({ operationId: id, ...input }),
          headers: socket.headers,
          method: 'POST',
        })
      );
    const recovered = await call('recover', { target });
    expect(await recovered.json()).toEqual({ result: { id } });
    const denied = await call('authorize', {});
    expect(denied.status).toBe(409);
    const claim = await call('claim', { claimant: 'other' });
    expect(await claim.json()).toEqual({
      result: { claimed: false, providerReceipt: null },
    });
  } finally {
    f.database.close();
  }
});
