import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { startCorrespondenceHost } from '../src/hosted/host-client.js';
import { createHostGateway } from '../src/hosted/host-gateway.js';
import { reconnectDelay, hostDeadline } from '../src/hosted/host-liveness.js';

test('simultaneous failures spread retries, capped at thirty seconds with finite handshake and heartbeat deadlines', () => {
  for (const attempt of [0, 1, 2, 5, 100, 1_000_000]) {
    const delays = Array.from({ length: 100 }, (_, n) =>
      reconnectDelay(attempt, n / 100)
    );
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(250);
    expect(Math.max(...delays)).toBeLessThanOrEqual(30_000);
    expect(new Set(delays).size).toBe(100);
  }
  expect(reconnectDelay(0, 0)).toBe(250);
  expect(reconnectDelay(2, 0)).toBe(1000);
  expect(reconnectDelay(100, 0)).toBe(15_000);
  expect(hostDeadline('connecting', 1)).toBe(10_001);
  expect(hostDeadline('connected', 10)).toBe(45_010);
});

test('an in-flight authorization answer cannot follow a client onto a replacement socket', async () => {
  const seen = Promise.withResolvers<null>();
  const finish = Promise.withResolvers<null>();
  const first = randomUUID();
  const observed: string[] = [];
  const server = Bun.serve({
    async fetch(request) {
      await request.text();
      observed.push(request.headers.get('x-dispatch-host-lease') ?? 'absent');
      seen.resolve(null);
      if (request.headers.has('x-dispatch-host-lease')) {
        await finish.promise;
      }
      return Response.json({ result: { authorized: true } });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  const gateway = createHostGateway({
    hostId: 'fixture',
    origin: server.url.origin,
    token: 'local',
  });
  try {
    await expect(gateway.authorize('test')).rejects.toThrow('host_unavailable');
    expect(observed).toEqual([]);
    gateway.bindLease({ isLive: () => true, token: first });
    const pending = gateway.authorize('operation');
    await seen.promise;
    gateway.bindLease({ isLive: () => true, token: randomUUID() });
    finish.resolve(null);
    await expect(pending).rejects.toThrow('host_unavailable');
    expect(observed).toEqual([first]);
  } finally {
    finish.resolve(null);
    await server.stop(true);
  }
});

test('a real loopback client publishes before readiness and never reconnects or flushes after a policy hold', async () => {
  const calls: string[] = [];
  let attempts = 0;
  const held = Promise.withResolvers<null>();
  const lease = randomUUID();
  const server = Bun.serve<{ fixture: boolean }>({
    fetch(request, instance) {
      if (instance.upgrade(request, { data: { fixture: true } })) {
        return;
      }
      if (request.headers.get('x-dispatch-host-lease') !== lease) {
        return new Response(null, { status: 401 });
      }
      calls.push('publish');
      return Response.json({ result: { authorized: true } });
    },
    hostname: '127.0.0.1',
    port: 0,
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw));
        calls.push(frame.type);
        if (frame.type === 'resume') {
          ws.send(
            JSON.stringify({
              generation: 1,
              lease,
              type: 'welcome',
              version: 2,
            })
          );
        }
        if (frame.type === 'ready') {
          ws.close(1008, 'retired');
          held.resolve(null);
        }
      },
      open() {
        attempts += 1;
      },
    },
  });
  const gateway = createHostGateway({
    hostId: 'fixture',
    origin: server.url.origin,
    token: 'test',
  });
  const client = startCorrespondenceHost({
    gateway,
    local: {
      admit: () => Promise.reject(new Error('unexpected_delivery')),
      flush: () => {
        calls.push('flush');
        return Promise.resolve();
      },
    },
    publish: () => gateway.authorize('synthetic'),
  });
  try {
    await held.promise;
    await Bun.sleep(600);
    expect(calls).toEqual(['resume', 'publish', 'ready']);
    expect(attempts).toBe(1);
    expect(client.status().state).toBe('held');
    expect(JSON.stringify(client.status())).not.toContain(lease);
    await expect(gateway.authorize('test')).rejects.toThrow('host_unavailable');
  } finally {
    await client.stop();
    await server.stop(true);
  }
});

for (const fault of ['missing welcome', 'missing pong', 'malformed response']) {
  test(`a loopback host stops using the old lease after ${fault}`, async () => {
    let now = 0;
    let connections = 0;
    const frames: string[] = [];
    const started = Promise.withResolvers<null>();
    const server = Bun.serve<{ fixture: boolean }>({
      fetch(request, instance) {
        if (instance.upgrade(request, { data: { fixture: true } })) {
          return;
        }
        return new Response(null, { status: 404 });
      },
      hostname: '127.0.0.1',
      port: 0,
      websocket: {
        message(ws, raw) {
          const frame = JSON.parse(String(raw));
          frames.push(frame.type);
          if (connections > 1) {
            ws.close(1008, 'done');
            return;
          }
          if (fault === 'malformed response') {
            ws.send('{}');
            started.resolve(null);
          } else if (fault === 'missing welcome') {
            started.resolve(null);
          } else if (frame.type === 'resume') {
            ws.send(
              JSON.stringify({
                generation: 1,
                lease: randomUUID(),
                type: 'welcome',
                version: 2,
              })
            );
          } else if (frame.type === 'ready') {
            ws.send(
              JSON.stringify({ generation: 1, type: 'pong', version: 2 })
            );
          } else if (frame.type === 'ping') {
            started.resolve(null);
          }
        },
        open() {
          connections += 1;
        },
      },
    });
    const gateway = createHostGateway({
      hostId: 'fixture',
      origin: server.url.origin,
      token: 'synthetic',
    });
    const client = startCorrespondenceHost({
      gateway,
      local: {
        admit: () => Promise.reject(new Error('unexpected_delivery')),
        flush: () => Promise.resolve(),
      },
      now: () => now,
      publish: () => Promise.resolve(),
    });
    try {
      if (fault === 'missing pong') {
        await client.initial;
        expect(client.status().state).toBe('connected');
        now = 15_000;
      }
      await started.promise;
      if (fault !== 'malformed response') {
        now = 45_001;
      }
      const end = Date.now() + 2500;
      while (client.status().state !== 'held' && Date.now() < end) {
        await Bun.sleep(20);
      }
      expect(client.status().state).toBe('held');
      expect(connections).toBe(fault === 'malformed response' ? 1 : 2);
      if (fault === 'missing pong') {
        expect(frames).toContain('ping');
      }
      await expect(gateway.authorize('synthetic')).rejects.toThrow(
        'host_unavailable'
      );
    } finally {
      await client.stop();
      await server.stop(true);
    }
  });
}
