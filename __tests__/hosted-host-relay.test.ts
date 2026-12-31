import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import { createHostAuthenticator } from '../src/hosted/host-auth.js';
import { startCorrespondenceHost } from '../src/hosted/host-client.js';
import { createHostGateway } from '../src/hosted/host-gateway.js';
import { createHostRelay } from '../src/hosted/host-relay.js';
import { hostServerFrameSchema } from '../src/hosted/host-wire.js';
import type { HostedCorrespondenceEnvelope } from '../src/hosted/correspondence-types.js';
import type { HostSession } from '../src/hosted/host-auth.js';
import type { HostAdmission } from '../src/hosted/host-queue.js';
import { relayFixture, station } from './hosted-relay-fixture.js';

const wait = async (predicate: () => boolean) => {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  expect(predicate()).toBe(true);
};

test('actual host socket recovers lost admission ACK and uploads scoped receipt/reply once', async () => {
  const database = new Database(':memory:');
  const host = { hostId: 'studio', incarnation: 'first', tenantId: 'tenant' };
  const token = randomUUID();
  const authenticate = createHostAuthenticator(() => [
    {
      expiresAt: Date.now() + 60_000,
      host,
      tokenHash: createHash('sha256').update(token).digest('hex'),
    },
  ]);
  const caller = {
    actorId: 'actor',
    grantId: 'grant',
    sessionMarker: 'marker',
    tenantId: 'tenant',
  };
  const target = {
    bindingGeneration: 1,
    contractHash: 'contract',
    hostId: host.hostId,
    hostIncarnation: host.incarnation,
    id: 'target',
    routeFingerprint: 'a'.repeat(64),
  };
  let active = true;
  const mailbox = createHostedCorrespondence({
    database,
    resolveSender: () => ({
      bindingGeneration: 1,
      conversationId: 'origin',
      routeFingerprint: 'origin',
    }),
    resolveTarget: () => target,
  });
  const receipt = mailbox.admit(caller, 'capability', {
    body: 'bounded message',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    operationKey: 'one',
    targetId: target.id,
  });
  const relay = createHostRelay({
    authenticate,
    authorizeOperation: () => active,
    database,
    isHostCurrent: () => true,
    mailbox,
    publishDirectory: () => ({
      hostId: host.hostId,
      incarnation: host.incarnation,
      sequence: 1,
    }),
  });
  interface SocketData {
    connection: ReturnType<typeof relay.accept> | null;
    session: HostSession;
  }
  let lost = false;
  const server = Bun.serve<SocketData>({
    fetch(request, instance) {
      if (new URL(request.url).pathname === '/hosts/studio/connect') {
        const session = authenticate(request);
        if (!session) {
          return new Response(null, { status: 401 });
        }
        if (
          instance.upgrade(request, { data: { connection: null, session } })
        ) {
          return;
        }
        return new Response(null, { status: 400 });
      }
      return relay.fetch(request);
    },
    hostname: '127.0.0.1',
    port: 0,
    websocket: {
      close(socket) {
        socket.data.connection?.close();
      },
      message(socket, message) {
        const text = String(message);
        if (!lost && JSON.parse(text).type === 'admitted') {
          lost = true;
          socket.close(1012, 'Drop before commit');
          return;
        }
        socket.data.connection?.receive(text);
      },
      open(socket) {
        socket.data.connection = relay.accept(socket.data.session, socket);
      },
    },
  });
  const gateway = createHostGateway({
    hostId: host.hostId,
    origin: server.url.origin,
    token,
  });
  const admissions = new Map<string, HostAdmission>();
  let nativeSubmissions = 0;
  let submitted = false;
  let uploaded = false;
  const local = {
    async admit(envelope: HostedCorrespondenceEnvelope) {
      const prior = admissions.get(envelope.receipt.id);
      if (prior) {
        return prior;
      }
      await gateway.reserve(envelope.receipt.id, envelope.receipt.target);
      const admission: HostAdmission = {
        localMessageId: 'local-original',
        reference: 'local-map',
        state: 'admitted',
      };
      admissions.set(envelope.receipt.id, admission);
      return admission;
    },
    async flush() {
      if (!admissions.size || uploaded) {
        return;
      }
      try {
        if (!submitted) {
          await gateway.authorize(receipt.id);
          const claim = await gateway.claimSubmission(
            receipt.id,
            'process',
            false
          );
          expect(claim.claimed).toBe(true);
          nativeSubmissions += 1;
          submitted = true;
        }
        await gateway.recordReceipt(receipt.id, {
          localMessageId: 'local-original',
          receiptReference: 'native-attempt',
          state: 'accepted',
        });
        await gateway.recordReply(receipt.id, {
          body: 'exact reply',
          localReplyId: 'local-reply',
          replyToLocalMessageId: 'local-original',
        });
        uploaded = true;
      } catch {
        // Retry only the upload with the same local evidence.
      }
    },
  };
  const client = startCorrespondenceHost({
    gateway,
    local,
    publish: async () => {
      await gateway.publishDirectory({
        ...host,
        entries: [],
        generatedAt: Date.now(),
        sequence: 1,
      });
    },
    replay: true,
  });
  try {
    await wait(() => uploaded);
    expect(lost).toBe(true);
    expect(admissions.size).toBe(1);
    expect(nativeSubmissions).toBe(1);
    expect(mailbox.inspect(caller, 'capability', receipt.id).reply?.body).toBe(
      'exact reply'
    );
    await expect(
      gateway.recordReply(receipt.id, {
        body: 'wrong',
        localReplyId: 'foreign',
        replyToLocalMessageId: 'other',
      })
    ).rejects.toThrow('host_request_rejected');
    active = false;
    await expect(gateway.authorize(receipt.id)).rejects.toThrow(
      'host_request_rejected'
    );
    // A host with a revoked grant still learns that the work was submitted.
    expect(await gateway.claimSubmission(receipt.id, 'process', false)).toEqual(
      {
        claimed: false,
        providerReceipt: {
          localMessageId: 'local-original',
          receiptReference: 'native-attempt',
          state: 'accepted',
        },
      }
    );
  } finally {
    await client.stop();
    await server.stop(true);
    database.close();
  }
});

const publish = async (
  relay: ReturnType<typeof createHostRelay>,
  lease: string
) => {
  const response = await relay.fetch(
    new Request('http://localhost/hosts/studio/directory', {
      body: '{}',
      headers: { 'x-dispatch-host-lease': lease },
      method: 'POST',
    })
  );
  expect(response.status).toBe(200);
};

test('a replayed resume delivers acknowledged operations again and then continues', async () => {
  const database = new Database(':memory:');
  const host = { hostId: 'studio', incarnation: 'first', tenantId: 'tenant' };
  const target = {
    bindingGeneration: 1,
    contractHash: 'contract',
    hostId: host.hostId,
    hostIncarnation: host.incarnation,
    id: 'target',
    routeFingerprint: 'a'.repeat(64),
  };
  const mailbox = createHostedCorrespondence({
    database,
    resolveSender: () => ({
      bindingGeneration: 1,
      conversationId: 'origin',
      routeFingerprint: 'origin',
    }),
    resolveTarget: () => target,
  });
  const admit = (operationKey: string) =>
    mailbox.admit(
      {
        actorId: 'actor',
        grantId: 'grant',
        sessionMarker: 'marker',
        tenantId: host.tenantId,
      },
      'capability',
      {
        body: operationKey,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationKey,
        targetId: target.id,
      }
    ).id;
  const relay = createHostRelay({
    authenticate: () => ({ assertCurrent: () => null, host }),
    authorizeOperation: () => true,
    database,
    isHostCurrent: () => true,
    mailbox,
    publishDirectory: () => ({}),
  });
  /** One connection. Every delivery gets the same answer as before. */
  const connect = async (replay: boolean) => {
    const delivered: string[] = [];
    const closed: string[] = [];
    const frames: string[] = [];
    const connection = relay.accept(
      { assertCurrent: () => null, host },
      {
        close: (_code, reason) => closed.push(reason),
        send: (frame) => frames.push(frame),
      }
    );
    connection.receive(
      JSON.stringify({
        ...(replay ? { replay } : {}),
        type: 'resume',
        version: 2,
      })
    );
    for (let text = frames.shift(); text; text = frames.shift()) {
      const frame = hostServerFrameSchema.parse(JSON.parse(text));
      if (frame.type === 'welcome') {
        await publish(relay, frame.lease);
        connection.receive(
          JSON.stringify({
            generation: frame.generation,
            type: 'ready',
            version: 2,
          })
        );
      }
      if (frame.type === 'delivery') {
        const { id } = frame.envelope.receipt;
        delivered.push(id);
        connection.receive(
          JSON.stringify({
            admission: {
              localMessageId: `local-${id}`,
              reference: id,
              state: 'admitted',
            },
            generation: frame.generation,
            operationId: id,
            sequence: frame.sequence,
            type: 'admitted',
            version: 2,
          })
        );
      }
    }
    connection.close();
    expect(closed).toEqual([]);
    return delivered;
  };
  try {
    const first = admit('one');
    const second = admit('two');
    expect(await connect(false)).toEqual([first, second]);
    expect(await connect(false)).toEqual([]);
    const third = admit('three');
    expect(await connect(true)).toEqual([first, second, third]);
    expect(await connect(false)).toEqual([]);
  } finally {
    database.close();
  }
});

test('an unreadable receipt cannot turn a spent claim into a final refusal', async () => {
  const f = relayFixture();
  try {
    const peer = f.connect();
    await peer.resume();
    const { id, target } = f.request('before-restore');
    const saved = f.mailbox.reserve(station, id, target);
    f.mailbox.claimSubmission(station, id, 'earlier');
    const probe = () =>
      f.relay.fetch(
        new Request(new URL('claim', f.url), {
          body: JSON.stringify({
            claimant: 'restored',
            operationId: id,
            probe: true,
          }),
          headers: peer.headers,
          method: 'POST',
        })
      );
    f.database.run(
      "UPDATE hosted_correspondence SET receipt=json_remove(receipt, '$.body') WHERE id=?",
      [id]
    );
    const pending = await probe();
    expect(pending.status).toBe(503);
    f.database.run('UPDATE hosted_correspondence SET receipt=? WHERE id=?', [
      JSON.stringify(saved),
      id,
    ]);
    const recovered = await probe();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({
      result: { claimed: false, providerReceipt: null },
    });
  } finally {
    f.database.close();
  }
});

test('a claim is refused for good only when the operation itself is refused', async () => {
  const database = new Database(':memory:');
  const host = { hostId: 'studio', incarnation: 'first', tenantId: 'tenant' };
  let current = true;
  const relay = createHostRelay({
    authenticate: () => ({ assertCurrent: () => null, host }),
    authorizeOperation: () => true,
    database,
    isHostCurrent: () => current,
    mailbox: createHostedCorrespondence({
      database,
      resolveSender: () => null,
      resolveTarget: () => null,
    }),
    publishDirectory: () => ({}),
  });
  const frames: string[] = [];
  const connection = relay.accept(
    { assertCurrent: () => null, host },
    {
      close: () => {
        throw new Error('unexpected_close');
      },
      send: (data) => frames.push(data),
    }
  );
  connection.receive(JSON.stringify({ type: 'resume', version: 2 }));
  const welcome = hostServerFrameSchema.parse(
    JSON.parse(frames.shift() ?? 'null')
  );
  if (welcome.type !== 'welcome') {
    throw new Error('missing_welcome');
  }
  await publish(relay, welcome.lease);
  connection.receive(
    JSON.stringify({
      generation: welcome.generation,
      type: 'ready',
      version: 2,
    })
  );
  const claim = async (
    body = JSON.stringify({ claimant: 'process', operationId: 'missing' })
  ) => {
    const response = await relay.fetch(
      new Request('http://localhost/hosts/studio/claim', {
        body,
        headers: { 'x-dispatch-host-lease': welcome.lease },
        method: 'POST',
      })
    );
    return response.status;
  };
  try {
    expect(await claim()).toBe(409);
    expect(await claim('{')).toBe(503);
    expect(await claim('{}')).toBe(503);
    current = false;
    expect(await claim()).toBe(503);
    current = true;
    database.run('DROP TABLE hosted_correspondence');
    expect(await claim()).toBe(503);
  } finally {
    database.close();
  }
});
