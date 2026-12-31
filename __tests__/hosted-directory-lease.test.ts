import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { startCorrespondenceHost } from '../src/hosted/host-client.js';
import { createHostGateway } from '../src/hosted/host-gateway.js';

const waitUntil = async (done: () => boolean) => {
  const end = Date.now() + 2100;
  while (!done() && Date.now() < end) {
    await Bun.sleep(20);
  }
  expect(done()).toBe(true);
};

for (const fault of [
  'initial refusal',
  'refresh mismatch',
  'late pong',
  'slow publish',
  'late welcome',
]) {
  test(`a loopback client cannot advance after ${fault}`, async () => {
    let now = 0;
    let publications = 0;
    let flushes = 0;
    const frames: string[] = [];
    const server = Bun.serve({
      fetch(request, instance) {
        if (!instance.upgrade(request)) {
          return new Response(null, { status: 404 });
        }
      },
      hostname: '127.0.0.1',
      port: 0,
      websocket: {
        message(ws, data) {
          const frame = JSON.parse(String(data));
          frames.push(frame.type);
          if (frame.type === 'resume') {
            if (fault === 'late welcome') {
              now = 10_000;
            }
            ws.send(
              JSON.stringify({
                generation: 1,
                lease: randomUUID(),
                type: 'welcome',
                version: 2,
              })
            );
          } else if (frame.type === 'ready' || frame.type === 'ping') {
            if (fault === 'late pong') {
              now = 10_000;
            }
            ws.send(
              JSON.stringify({ generation: 1, type: 'pong', version: 2 })
            );
          }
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
        flush: () => {
          flushes += 1;
          return Promise.resolve();
        },
      },
      now: () => now,
      publish: () => {
        publications += 1;
        if (fault === 'initial refusal') {
          return Promise.reject(new Error('host_request_rejected'));
        }
        if (fault === 'slow publish') {
          now = 10_000;
        }
        if (fault === 'refresh mismatch' && publications === 2) {
          return Promise.reject(new Error('directory_ack_mismatch'));
        }
        return Promise.resolve();
      },
    });
    try {
      await client.initial;
      if (fault === 'refresh mismatch') {
        expect(client.status().state).toBe('connected');
        now = 30_000;
        await waitUntil(() => client.status().lastSeenAt === now);
        now = 60_000;
        await waitUntil(() => client.status().state === 'held');
        expect(publications).toBe(2);
      } else {
        expect(client.status().state).toBe(
          fault === 'initial refusal' ? 'held' : 'unavailable'
        );
        expect(publications).toBe(fault === 'late welcome' ? 0 : 1);
        expect(frames.includes('ready')).toBe(fault === 'late pong');
        expect(flushes).toBe(0);
      }
      await expect(gateway.authorize('blocked')).rejects.toThrow(
        'host_unavailable'
      );
      if (client.status().state === 'held') {
        expect(client.status().nextAttemptAt).toBeNull();
      }
    } finally {
      await client.stop();
      await server.stop(true);
    }
  });
}
