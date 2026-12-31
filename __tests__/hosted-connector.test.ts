import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { deriveMcpToolName } from '@ontrails/core';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import { createHostedSessionLinks } from '../src/hosted/session-links.js';
import { createQuietMcp } from '../src/hosted/quiet-mcp.js';
import { QUIET_CAPABILITY_META } from '../src/hosted/quiet-context.js';

const principal = {
  actorId: 'actor',
  audience: 'https://dispatch.example/mcp',
  expiresAt: Date.now() + 120_000,
  grantId: 'grant',
  issuer: 'https://issuer.example/api/auth',
  scopes: [
    'dispatch:inventory:read',
    'dispatch:message:read',
    'dispatch:message:send',
  ],
  tenantId: 'tenant',
};

const fixture = (exclusive: boolean, inventoryOnly = false) => {
  const database = new Database(':memory:');
  const origin = {
    bindingGeneration: 1,
    conversationId: 'operator-selected',
    routeFingerprint: 'origin',
  };
  const links = createHostedSessionLinks(database, {
    deliverChallenge: () => Promise.reject(new Error('unexpected challenge')),
    resolveTarget: () => {
      throw new Error('unexpected link');
    },
  });
  const mailbox = createHostedCorrespondence({
    database,
    resolveSender: () => origin,
    resolveTarget: (_caller, id) => ({
      bindingGeneration: 1,
      contractHash: 'contract',
      hostId: 'private-host',
      hostIncarnation: 'private-generation',
      id,
      routeFingerprint: 'a'.repeat(64),
    }),
  });
  const mcp = createQuietMcp({
    audience: principal.audience,
    connector: inventoryOnly ? 'inventory' : 'correspondence',
    inventory: () => [
      { ...principal, id: 'one', label: 'One', state: 'unknown' },
      {
        ...principal,
        actorId: 'other',
        id: 'two',
        label: 'hidden',
        state: 'unknown',
      },
    ],
    issuer: principal.issuer,
    links: exclusive
      ? {
          ...links,
          // Even a valid, previously linked capability must not select another sender.
          authorize: () => ({
            bindingGeneration: 1,
            conversationId: 'sibling',
            state: 'active',
          }),
        }
      : links,
    mailbox,
    resolveDedicatedSession: exclusive
      ? () => Promise.resolve(origin)
      : undefined,
    verifyAccessToken: () => Promise.resolve(principal),
  });
  const call = async (trailId: string, args: unknown, meta = {}) => {
    const res = await mcp.fetch(
      new Request(principal.audience, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            _meta: meta,
            arguments: args,
            name: deriveMcpToolName('dispatch-hosted', trailId),
          },
        }),
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer synthetic',
          'content-type': 'application/json',
        },
        method: 'POST',
      })
    );
    const text = await res.text();
    const event = text.split('\n').findLast((line) => line.startsWith('data:'));
    return JSON.parse(event ? event.slice(5) : text).result;
  };
  return {
    call,
    async close() {
      await mcp.close();
      database.close();
    },
    complete(id: string) {
      const host = {
        hostId: 'private-host',
        incarnation: 'private-generation',
        tenantId: principal.tenantId,
      };
      const [envelope] = mailbox.pending(host, 1);
      if (!envelope) {
        throw new Error('Missing synthetic message');
      }
      mailbox.reserve(host, id, envelope.receipt.target);
      mailbox.recordReceipt(host, id, {
        localMessageId: 'private-message',
        receiptReference: 'private-evidence',
        state: 'accepted',
      });
      mailbox.recordReply(host, id, {
        body: 'synthetic reply',
        localReplyId: 'private-reply',
        replyToLocalMessageId: 'private-message',
      });
    },
    mcp,
    pending: () =>
      mailbox.pending(
        {
          hostId: 'private-host',
          incarnation: 'private-generation',
          tenantId: principal.tenantId,
        },
        10
      ),
  };
};

const message = () => ({
  body: 'synthetic body',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  operationKey: 'key',
  targetId: 'one',
});

test('connector derives only address list and three receipt tools, without route details', async () => {
  const f = fixture(true);
  try {
    expect(f.mcp.manifest.tools.map(({ trailId }) => trailId)).toEqual([
      'hosted.inventory.list',
      'hosted.message.inspect',
      'hosted.message.send',
      'hosted.message.wait',
    ]);
    const discovery = await f.mcp.fetch(
      new Request(
        'https://dispatch.example/.well-known/oauth-protected-resource/mcp'
      )
    );
    const metadata = await discovery.json();
    expect(metadata.scopes_supported).toEqual(principal.scopes);
    const list = await f.call('hosted.inventory.list', {});
    expect(list.structuredContent.entries).toEqual([
      { id: 'one', label: 'One', state: 'unknown' },
    ]);
    for (const operation of [
      'hosted.inventory.get',
      'hosted.session.link',
      'hosted.message.reply',
    ]) {
      const result = await f.call(operation, { id: 'one' });
      expect(result.isError).toBe(true);
    }
    const sent = await f.call('hosted.message.send', message());
    const { id } = sent.structuredContent.receipt;
    const inspected = await f.call('hosted.message.inspect', { id });
    const waited = await f.call('hosted.message.wait', { id, timeoutMs: 0 });
    for (const result of [sent, inspected, waited]) {
      expect(result.structuredContent.receipt.id).toBe(id);
      expect(JSON.stringify(result)).not.toMatch(
        /private-host|routeFingerprint|operator-selected|synthetic body/
      );
    }
  } finally {
    await f.close();
  }
});

test('connector returns only the public receipt on retry, inspect and wait after a host reply', async () => {
  const f = fixture(true);
  try {
    const input = message();
    const send = await f.call('hosted.message.send', input);
    const { id } = send.structuredContent.receipt;
    f.complete(id);
    const results = [
      await f.call('hosted.message.send', input),
      await f.call('hosted.message.inspect', { id }),
      await f.call('hosted.message.wait', { id, timeoutMs: 0 }),
    ];
    for (const result of results) {
      expect(result.structuredContent.receipt).toEqual({
        createdAt: expect.any(String),
        expiresAt: input.expiresAt,
        id,
        providerReceipt: { state: 'accepted' },
        rejection: null,
        reply: { body: 'synthetic reply' },
        reservedAt: expect.any(String),
        target: { id: 'one' },
      });
      expect(JSON.stringify(result)).not.toMatch(
        /private-|routeFingerprint|operator-selected|synthetic body/
      );
    }
  } finally {
    await f.close();
  }
});

test('a shared client without protected per-thread credentials can discover only the address list', async () => {
  const f = fixture(false, true);
  try {
    expect(f.mcp.manifest.tools.map(({ trailId }) => trailId)).toEqual([
      'hosted.inventory.list',
    ]);
    const metadata = await f.mcp.fetch(
      new Request(
        'https://dispatch.example/.well-known/oauth-protected-resource'
      )
    );
    const data = await metadata.json();
    expect(data.scopes_supported).toEqual(['dispatch:inventory:read']);
    for (const id of [
      'hosted.message.send',
      'hosted.message.inspect',
      'hosted.message.wait',
      'hosted.session.link',
    ]) {
      const result = await f.call(id, message(), {
        'com.anthropic/session': 'copied',
        [QUIET_CAPABILITY_META]: 'borrowed',
      });
      expect(result.isError).toBe(true);
    }
    expect(f.pending()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('connector discovery confers no shared mailbox or link authority', async () => {
  const f = fixture(false);
  try {
    const list = await f.call('hosted.inventory.list', {});
    expect(list.structuredContent.entries).toHaveLength(1);
    const send = await f.call('hosted.message.send', message(), {
      'com.anthropic/session': 'copied',
    });
    expect(send.isError).toBe(true);
    const forged = await f.call('hosted.message.send', message(), {
      'com.anthropic/session': 'copied',
      [QUIET_CAPABILITY_META]: 'forged',
    });
    expect(forged.isError).toBe(true);
    const link = await f.call('hosted.session.link', { conversationId: 'one' });
    expect(link.isError).toBe(true);
    expect(f.pending()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('a dedicated grant refuses a supplied shared capability before admission', async () => {
  const f = fixture(true);
  try {
    const result = await f.call('hosted.message.send', message(), {
      [QUIET_CAPABILITY_META]: 'unexpected',
      'com.anthropic/session': 'old',
    });
    expect(result.isError).toBe(true);
    expect(f.pending()).toHaveLength(0);
  } finally {
    await f.close();
  }
});
