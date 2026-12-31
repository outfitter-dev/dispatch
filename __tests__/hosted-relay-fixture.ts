import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import { createHostAuthenticator } from '../src/hosted/host-auth.js';
import { createHostRelay } from '../src/hosted/host-relay.js';
import type { HostServerFrame } from '../src/hosted/host-wire.js';
import { hostServerFrameSchema } from '../src/hosted/host-wire.js';

export const station = {
  hostId: 'fixture',
  incarnation: 'generation-1',
  tenantId: 'synthetic',
};
export const caller = {
  actorId: 'actor',
  grantId: 'grant',
  sessionMarker: 'marker',
  tenantId: station.tenantId,
};
export const origin = {
  bindingGeneration: 1,
  conversationId: 'outbox',
  routeFingerprint: 'original',
};
export const recipient = {
  bindingGeneration: 1,
  contractHash: 'contract',
  hostId: station.hostId,
  hostIncarnation: station.incarnation,
  id: 'target',
  routeFingerprint: 'a'.repeat(64),
};

export const relayFixture = (credentialLifetime = 60_000) => {
  const database = new Database(':memory:');
  let token = randomUUID();
  let time = Date.now();
  let current = true;
  const blocked = new Set<string>();
  const now = () => time;
  const expiresAt = time + credentialLifetime;
  const authenticate = createHostAuthenticator(
    () => [
      {
        expiresAt,
        host: station,
        tokenHash: createHash('sha256').update(token).digest('hex'),
      },
    ],
    now
  );
  const mailbox = createHostedCorrespondence({
    database,
    now,
    resolveSender: () => origin,
    resolveTarget: () => recipient,
  });
  const relay = createHostRelay({
    authenticate,
    authorizeOperation: (_host, envelope) => !blocked.has(envelope.grantId),
    database,
    isHostCurrent: () => current,
    mailbox,
    now,
    publishDirectory: (_host, input) => {
      if (input && typeof input === 'object' && 'fault' in input) {
        throw new Error('simulated storage failure');
      }
      if (input && typeof input === 'object' && 'reject' in input) {
        throw new Error('directory_snapshot_stale');
      }
      return {};
    },
  });
  const url = 'https://relay.example.test/hosts/fixture/';
  const headers = { authorization: `Bearer ${token}` };
  const connect = () => {
    const frames: HostServerFrame[] = [];
    const closed: number[] = [];
    const session = authenticate(new Request(url, { headers }));
    if (!session) {
      throw new Error('missing_host_session');
    }
    const connection = relay.accept(session, {
      close: (code) => closed.push(code),
      send: (data) =>
        frames.push(hostServerFrameSchema.parse(JSON.parse(data))),
    });
    const receive = (frame: object) =>
      connection.receive(
        JSON.stringify({
          generation: connection.generation,
          version: 2,
          ...frame,
        })
      );
    return {
      closed,
      connection,
      frames,
      headers: { ...headers } as Record<string, string>,
      receive,
      async resume(replay = false, ready = true) {
        connection.receive(
          JSON.stringify({
            ...(replay ? { replay } : {}),
            type: 'resume',
            version: 2,
          })
        );
        const welcome = frames.shift();
        assert.equal(welcome?.type, 'welcome');
        if (welcome?.type === 'welcome') {
          this.headers['x-dispatch-host-lease'] = welcome.lease;
          if (ready) {
            const response = await relay.fetch(
              new Request(new URL('directory', url), {
                body: '{}',
                headers: this.headers,
                method: 'POST',
              })
            );
            assert.equal(response.status, 200);
            receive({ type: 'ready' });
            assert.equal(frames.shift()?.type, 'pong');
          }
        }
      },
    };
  };
  return {
    advance: (ms: number) => {
      time += ms;
    },
    blocked,
    connect,
    database,
    headers,
    mailbox,
    now,
    relay,
    request(operationKey: string, grantId = caller.grantId, ttl = 10_000) {
      return mailbox.admit({ ...caller, grantId }, 'cap', {
        body: `private-${operationKey}`,
        expiresAt: new Date(time + ttl).toISOString(),
        operationKey,
        targetId: recipient.id,
      });
    },
    retire: () => {
      current = false;
    },
    rotate: () => {
      token = randomUUID();
      headers.authorization = `Bearer ${token}`;
    },
    url,
  };
};
