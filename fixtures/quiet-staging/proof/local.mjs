import assert from 'node:assert/strict';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { deriveMcpToolName } from '@ontrails/core';

import { authorizeClient } from './client.mjs';
import { createLocalIssuer } from './issuer.mjs';
import { startLocalWorker } from './worker.mjs';

const resource = 'https://dispatch.example.test/mcp';
const scopes = [
  'dispatch:inventory:read',
  'dispatch:message:read',
  'dispatch:message:send',
];
const tool = (id) => deriveMcpToolName('dispatch-hosted', `hosted.${id}`);

const connect = async (worker, token) => {
  const client = new Client({ name: 'dispatch-reference', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    fetch: (url, init) => worker.request(new Request(url, init)),
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
};

const sharedClient = async (issuer, existingClient, id) => {
  const shared = await startLocalWorker(issuer, resource);
  try {
    const client =
      existingClient ??
      (await authorizeClient(issuer, shared, resource, [
        'dispatch:inventory:read',
      ]));
    await shared.enroll([client.grant]);
    const connection = await connect(
      shared,
      existingClient ? client.access : await client.refresh()
    );
    try {
      const { tools } = await connection.listTools();
      assert.deepEqual(
        tools.map(({ name }) => name),
        [tool('inventory.list')]
      );
      const list = await connection.callTool({
        arguments: {},
        name: tool('inventory.list'),
      });
      assert.deepEqual(list.structuredContent.entries, []);
      const denied = await connection.callTool({
        _meta: { 'com.anthropic/session': 'copied' },
        arguments: { id },
        name: tool('message.inspect'),
      });
      assert.equal(denied.isError, true);
      console.log('Shared manifest SHA-256', shared.contractHash());
    } finally {
      await connection.close();
    }
  } finally {
    await shared.close();
  }
};

const run = async (issuer, worker) => {
  const client = await authorizeClient(issuer, worker, resource, scopes);
  const refused = async (token) => {
    const response = await worker.request(
      new Request(resource, {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    assert.equal(response.status, 401);
    await response.body?.cancel();
  };
  await refused(client.access);
  await worker.enroll([
    { ...client.grant, grantId: 'machine', oauthSessionHash: undefined },
  ]);
  await refused(client.access);
  await worker.enroll([
    {
      ...client.grant,
      grantId: 'another-login',
      oauthSessionHash: 'f'.repeat(64),
    },
  ]);
  await refused(client.access);
  await worker.enroll([client.grant]);
  await worker.publish();
  const diagnostics = await worker.status();
  assert.equal(diagnostics.observer, 'gateway');
  assert.equal(diagnostics.activeGrants, 1);
  assert.equal(diagnostics.stations.length, 1);
  const [{ lastConfirmedAgeMs, publicationAgeMs, ...status }] =
    diagnostics.stations;
  assert.ok(lastConfirmedAgeMs >= 0 && lastConfirmedAgeMs < 45_000);
  assert.ok(publicationAgeMs >= 0 && publicationAgeMs < 300_000);
  assert.deepEqual(
    [status],
    [
      {
        activeGrants: 1,
        awaitingAdmission: false,
        backlog: {
          oldestQueuedAgeMs: null,
          queued: 0,
          reserved: 0,
          unknownReceipts: 0,
        },
        credential: 'current',
        directory: 'fresh',
        lease: 'current',
        publishedEntries: 2,
        slot: 0,
      },
    ]
  );
  const nonOperator = await worker.request(
    new Request(new URL('/operator/status', resource), {
      headers: { authorization: `Bearer ${client.access}` },
    })
  );
  assert.equal(nonOperator.status, 401);
  await nonOperator.body?.cancel();
  const initial = await connect(worker, client.access);
  const payload = {
    body: 'Synthetic connector check',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    operationKey: crypto.randomUUID(),
    targetId: 'recipient',
  };
  let id;
  try {
    const { tools } = await initial.listTools();
    assert.deepEqual(
      tools.map(({ name }) => name).toSorted(),
      ['inventory.list', 'message.inspect', 'message.send', 'message.wait']
        .map(tool)
        .toSorted()
    );
    const list = await initial.callTool({
      arguments: {},
      name: tool('inventory.list'),
    });
    assert.deepEqual(
      list.structuredContent.entries.map((entry) => entry.id),
      [payload.targetId]
    );
    const self = await initial.callTool({
      arguments: { ...payload, targetId: 'test-outbox' },
      name: tool('message.send'),
    });
    assert.equal(self.isError, true);
    const sent = await initial.callTool({
      arguments: payload,
      name: tool('message.send'),
    });
    ({ id } = sent.structuredContent.receipt);
    assert.ok(id);
  } finally {
    await initial.close();
  }
  await sharedClient(issuer, client, id);
  const refreshed = await client.refresh();
  const resumed = await connect(worker, refreshed);
  try {
    for (const [operation, args] of [
      ['send', payload],
      ['inspect', { id }],
      ['wait', { id, timeoutMs: 0 }],
    ]) {
      const result = await resumed.callTool({
        arguments: args,
        name: tool(`message.${operation}`),
      });
      assert.equal(result.structuredContent.receipt.id, id);
      if (operation === 'wait') {
        assert.equal(result.structuredContent.timedOut, true);
      }
    }
    const before = await worker.status();
    assert.ok(
      Number.isSafeInteger(before.sqliteBytes) && before.sqliteBytes > 0
    );
    const traffic = await worker.measure(resumed, tool);
    const after = await worker.status();
    assert.ok(Number.isSafeInteger(after.sqliteBytes) && after.sqliteBytes > 0);
    console.log(
      'Local workerd usage',
      JSON.stringify({
        ...traffic,
        afterBytes: after.sqliteBytes,
        beforeBytes: before.sqliteBytes,
      })
    );
    await worker.publish(2);
    for (const [operation, args] of [
      ['send', payload],
      ['inspect', { id }],
      ['wait', { id, timeoutMs: 0 }],
    ]) {
      const denied = await resumed.callTool({
        arguments: args,
        name: tool(`message.${operation}`),
      });
      assert.equal(denied.isError, true);
      assert.ok(!JSON.stringify(denied).includes(id));
    }
  } finally {
    await resumed.close();
  }
  await client.replay();
  // Refresh reuse revokes the refresh family. Confirm the same signed access
  // token works immediately before testing local enrollment removal.
  const prior = await connect(worker, refreshed);
  try {
    const available = await prior.listTools();
    assert.equal(available.tools.length, 4);
  } finally {
    await prior.close();
  }
  await worker.enroll([]);
  const revoked = await worker.status();
  assert.equal(revoked.activeGrants, 0);
  assert.equal(revoked.stations[0].activeGrants, 0);
  await refused(refreshed);
  await refused(client.access);
  assert.ok(worker.contractHash());
  console.log('Manifest SHA-256', worker.contractHash());
  console.log(
    'PASS local workerd / SDK connector: consent, denial, PKCE, four tools, shared inventory only, grant checks, reconnect, rebind denial, rotation, reuse denial, removal'
  );
};

const restricted = await createLocalIssuer({
  resource,
  scopes: ['dispatch:inventory:read'],
});
try {
  await sharedClient(restricted, undefined, crypto.randomUUID());
  console.log(
    'PASS inventory-only discovery, OAuth, refresh and empty address list'
  );
} finally {
  restricted.close();
}

const issuer = await createLocalIssuer({ resource, scopes });
let worker;
try {
  worker = await startLocalWorker(issuer, resource, true);
  await run(issuer, worker);
} finally {
  issuer.close();
  await worker?.close();
}
