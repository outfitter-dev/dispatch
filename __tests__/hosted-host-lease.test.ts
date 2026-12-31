import { expect, test } from 'bun:test';

import { openHostQueue } from '../src/hosted/host-queue.js';
import { relayFixture, station } from './hosted-relay-fixture.js';

const post = (
  f: ReturnType<typeof relayFixture>,
  headers: Record<string, string>,
  body: string | ReadableStream<Uint8Array> = '{}'
) =>
  f.relay.fetch(
    new Request(new URL('directory', f.url), { body, headers, method: 'POST' })
  );

test('a bearer copy cannot evict an active owner or use its directory authority', async () => {
  const f = relayFixture();
  try {
    const first = f.connect();
    await first.resume();
    expect(() => f.connect()).toThrow('host_already_connected');
    expect(first.closed).toEqual([]);
    const noLease = await post(f, f.headers);
    expect(noLease.status).toBe(401);
    const invalid = await post(f, {
      ...f.headers,
      'x-dispatch-host-lease': 'wrong',
    });
    expect(invalid.status).toBe(401);
    const valid = await post(f, first.headers);
    expect(valid.status).toBe(200);
    expect(openHostQueue(f.database, station).current().generation).toBe(1);
    const one = f.request('one');
    f.relay.notify(station);
    expect(first.frames.at(-1)).toMatchObject({
      envelope: { receipt: { id: one.id } },
      type: 'delivery',
    });
  } finally {
    f.database.close();
  }
});

test('only a resumed station may publish and pending work waits for readiness', async () => {
  const f = relayFixture();
  try {
    f.request('first');
    const stationSocket = f.connect();
    await stationSocket.resume(false, false);
    f.relay.notify(station);
    expect(stationSocket.frames).toEqual([]);
    const published = await post(f, stationSocket.headers);
    expect(published.status).toBe(200);
    stationSocket.receive({ type: 'ready' });
    expect(stationSocket.frames.shift()?.type).toBe('pong');
    expect(stationSocket.frames[0]?.type).toBe('delivery');
    stationSocket.receive({ type: 'ready' });
    expect(stationSocket.closed).toEqual([1008]);
  } finally {
    f.database.close();
  }
});

test('a closed lease cannot complete a slow write or be reused by the same bearer', async () => {
  const f = relayFixture();
  try {
    const initial = f.connect();
    await initial.resume();
    const first = initial.headers;
    const started = Promise.withResolvers<null>();
    const finish = Promise.withResolvers<null>();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        started.resolve(null);
        await finish.promise;
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
    });
    const pending = post(f, first, body);
    await started.promise;
    initial.connection.close();
    const next = f.connect();
    await next.resume();
    finish.resolve(null);
    const response = await pending;
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(
      first['x-dispatch-host-lease'] ?? 'missing'
    );
    const late = await post(f, first);
    expect(late.status).toBe(401);
    const fresh = await post(f, next.headers);
    expect(fresh.status).toBe(200);
  } finally {
    f.database.close();
  }
});

test('lease expiry is independent of bearer expiry and server notifications do not renew it', async () => {
  const f = relayFixture(180_000);
  try {
    const first = f.connect();
    await first.resume();
    f.advance(44_999);
    f.relay.notify(station);
    const fresh = await post(f, first.headers);
    expect(fresh.status).toBe(200);
    f.advance(1);
    const denied = await post(f, first.headers);
    expect(denied.status).toBe(503);
    expect(await denied.json()).toEqual({ error: 'host_request_retryable' });
    const successor = f.connect();
    await successor.resume();
    expect(first.closed).toEqual([1011]);
    expect(successor.connection.generation).toBe(2);
    first.receive({ type: 'ping' });
    expect(first.frames).toEqual([]);
    f.advance(30_000);
    successor.receive({ type: 'ping' });
    expect(successor.frames.shift()).toMatchObject({
      generation: 2,
      type: 'pong',
    });
    f.advance(30_000);
    expect(() => f.connect()).toThrow('host_already_connected');
    successor.receive({ generation: 1, type: 'ping' });
    expect(successor.closed).toEqual([1008]);
  } finally {
    f.database.close();
  }
});

test('a silent handshake expires and a delayed old resume cannot fence its successor', async () => {
  const f = relayFixture();
  try {
    const silent = f.connect();
    f.advance(10_000);
    const later = f.connect();
    await later.resume();
    expect(silent.closed).toEqual([1011]);
    silent.connection.receive(JSON.stringify({ type: 'resume', version: 2 }));
    expect(silent.frames).toEqual([]);
    expect(later.closed).toEqual([]);
  } finally {
    f.database.close();
  }
});

test('ready cannot skip a current directory even when replay was requested', async () => {
  const f = relayFixture();
  try {
    f.request('first');
    const socket = f.connect();
    await socket.resume(true, false);
    socket.receive({ type: 'ready' });
    expect(socket.closed).toEqual([1008]);
    expect(socket.frames).toEqual([]);
  } finally {
    f.database.close();
  }
});

test('a rejected publication retires its lease immediately, including at refresh', async () => {
  for (const ready of [false, true]) {
    const f = relayFixture();
    try {
      const socket = f.connect();
      await socket.resume(false, ready);
      const response = await post(f, socket.headers, '{"reject":true}');
      expect(response.status).toBe(409);
      expect(socket.closed).toEqual([1008]);
      f.request('first');
      f.relay.notify(station);
      socket.receive({ type: ready ? 'ping' : 'ready' });
      expect(socket.frames).toEqual([]);
      const socketResponse = await post(f, socket.headers);
      // The original 409 and 1008 remain policy holds. After removal the
      // relay has no owner and still refuses every write until a handshake.
      expect(socketResponse.status).toBe(503);
      expect(socket.frames).toEqual([]);
    } finally {
      f.database.close();
    }
  }
});

test('a storage error reading ownership rejects a live RPC without reporting bad credentials', async () => {
  const f = relayFixture();
  try {
    const owner = f.connect();
    await owner.resume();
    f.database.run(
      'ALTER TABLE hosted_host_connections RENAME TO offline_connections'
    );
    const refused = await post(f, owner.headers);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'host_request_retryable' });
  } finally {
    f.database.close();
  }
});

test('a rotated verifier replaces a revoked owner and rejects delayed frames and RPCs', async () => {
  const f = relayFixture();
  try {
    const stale = f.connect();
    await stale.resume();
    f.rotate();
    const owner = f.connect();
    await owner.resume();
    expect(owner.connection.generation).toBe(2);
    expect(stale.closed).toEqual([1008]);
    stale.receive({ type: 'ping' });
    expect(stale.frames).toEqual([]);
    const staleResponse = await post(f, stale.headers);
    expect(staleResponse.status).toBe(401);
    const ownerResponse = await post(f, owner.headers);
    expect(ownerResponse.status).toBe(200);
  } finally {
    f.database.close();
  }
});

test('storage failure retires a lease without turning a directory refresh into a policy hold', async () => {
  const f = relayFixture();
  try {
    const first = f.connect();
    await first.resume();
    const response = await post(f, first.headers, '{"fault":true}');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'host_request_retryable' });
    expect(first.closed).toEqual([1011]);
    const retry = f.connect();
    await retry.resume();
    f.request('next');
    f.relay.notify(station);
    expect(retry.frames.shift()?.type).toBe('delivery');
  } finally {
    f.database.close();
  }
});
