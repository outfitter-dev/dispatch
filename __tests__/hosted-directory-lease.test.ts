import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createStationControl } from '../src/hosted/station-control.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startConfiguredCorrespondenceHost } from '../src/hosted/configured-host.js';
import { openIdentityStore } from '../src/store/identity/store.js';

import { startCorrespondenceHost } from '../src/hosted/host-client.js';
import { createHostGateway } from '../src/hosted/host-gateway.js';
import { relayFixture, station } from './hosted-relay-fixture.js';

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

const loopback = (respond: (request: Request) => Promise<Response>) => {
  const ready: number[] = [];
  const server = Bun.serve({
    fetch(request, instance) {
      if (!instance.upgrade(request)) {
        return respond(request);
      }
    },
    hostname: '127.0.0.1',
    port: 0,
    websocket: {
      message(ws, data) {
        const frame = JSON.parse(String(data));
        if (frame.type === 'resume') {
          ws.send(
            JSON.stringify({
              generation: 1,
              lease: randomUUID(),
              type: 'welcome',
              version: 2,
            })
          );
        } else if (frame.type === 'ready' || frame.type === 'ping') {
          if (frame.type === 'ready') {
            ready.push(frame.generation);
          }
          ws.send(JSON.stringify({ generation: 1, type: 'pong', version: 2 }));
        }
      },
    },
  });
  return { ready, server };
};

test('a relay restart during a directory refresh reconnects if the HTTP refusal arrives before socket closure', async () => {
  const f = relayFixture();
  let now = 0;
  const leases: (string | null)[] = [];
  const { server, ready } = loopback(async (request) => {
    leases.push(request.headers.get('x-dispatch-host-lease'));
    if (leases.length === 2) {
      // A new instance still authenticates the station but has no socket owner.
      // Deliberately leave the client socket open until the HTTP error arrives.
      return f.relay.fetch(request);
    }
    await request.text();
    return Response.json({
      result: {
        hostId: station.hostId,
        incarnation: station.incarnation,
        sequence: 1,
      },
    });
  });
  const gateway = createHostGateway({
    hostId: station.hostId,
    origin: server.url.origin,
    token: f.headers.authorization.slice('Bearer '.length),
  });
  const snapshot = {
    ...station,
    entries: [],
    generatedAt: Date.now(),
    sequence: 1,
  };
  const client = startCorrespondenceHost({
    gateway,
    local: {
      admit: () => Promise.reject(new Error('unexpected_delivery')),
      flush: () => Promise.resolve(),
    },
    now: () => now,
    publish: async () => {
      await gateway.publishDirectory(snapshot);
    },
  });
  try {
    await client.initial;
    now = 30_000;
    await waitUntil(() => client.status().lastSeenAt === now);
    now = 60_000;
    await waitUntil(
      () => leases.length >= 3 || client.status().state === 'held'
    );
    expect(client.status().state).not.toBe('held');
    await waitUntil(
      () => client.status().state === 'connected' && ready.length === 2
    );
    expect(leases).toHaveLength(3);
    expect(leases[0]).toBeTruthy();
    expect(leases[1]).toEqual(leases[0]);
    expect(leases[2]).not.toEqual(leases[0]);
  } finally {
    await client.stop();
    await server.stop(true);
    f.database.close();
  }
});

test('an authorization crossing the deadline cannot reach a provider before the next timer tick', async () => {
  let now = 0;
  let calls = 0;
  const { server } = loopback(async (request) => {
    await request.text();
    calls += 1;
    now = 45_000;
    return Response.json({ result: { authorized: true } });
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
    await client.initial;
    expect(client.status().state).toBe('connected');
    await expect(gateway.authorize('late')).rejects.toThrow('host_unavailable');
    await expect(gateway.authorize('repeat')).rejects.toThrow(
      'host_unavailable'
    );
    expect(calls).toBe(1);
  } finally {
    await client.stop();
    await server.stop(true);
  }
});

test('a configured host confirms its lost snapshot then publishes current routes before replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-lease-'));
  const identity = openIdentityStore(join(root, 'identity.sqlite')).unwrap();
  const hostId = identity.ensureHost({ name: 'synthetic' }).unwrap().id;
  const snapshots: { generatedAt: number; sequence: number }[] = [];
  const { server, ready } = loopback(async (request) => {
    const snapshot = (await request.json()) as {
      generatedAt: number;
      sequence: number;
    };
    snapshots.push(snapshot);
    if (snapshots.length === 1) {
      return new Response(null, { status: 503 });
    }
    return Response.json({
      result: { hostId, incarnation: 'one', sequence: snapshot.sequence },
    });
  });
  const control = new Database(':memory:');
  const configuration = {
    claudePath: '/unavailable/synthetic',
    expectedContractHash: 'a'.repeat(64),
    gatewayOrigin: server.url.origin,
    host: { hostId, incarnation: 'one', tenantId: 'fixture' },
    senderMappings: [],
  };
  const settings = createStationControl(control, configuration);
  await settings.enroll(identity.databaseConnection());
  await expect(
    startConfiguredCorrespondenceHost({
      configuration,
      control,
      identity,
      token: 'synthetic',
    })
  ).rejects.toThrow('ingress_disabled');
  expect(snapshots).toHaveLength(0);
  settings.enable();
  const handle = await startConfiguredCorrespondenceHost({
    configuration,
    control,
    identity,
    replay: true,
    token: 'synthetic',
  });
  try {
    await waitUntil(() => handle.status().state === 'connected');
    expect(ready).toEqual([1]);
    expect(snapshots.map((s) => s.sequence)).toEqual([1, 1, 2]);
    expect(snapshots[0]).toEqual(snapshots[1]);
    expect(snapshots[2]?.generatedAt).toBeGreaterThan(
      snapshots[0]?.generatedAt ?? 0
    );
    expect(handle.status().directory).toBe('current');
    settings.disable();
    await waitUntil(() => handle.status().state === 'held');
    expect(handle.status().ingress).toBe('disabled');
    expect(handle.status().nextAttemptAt).toBeNull();
  } finally {
    await handle.stop();
    control.close();
    identity.close();
    await server.stop(true);
    rmSync(root, { force: true, recursive: true });
  }
});
