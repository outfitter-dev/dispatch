import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { deriveMcpToolName } from '@ontrails/core';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import { createHostedSessionLinks } from '../src/hosted/session-links.js';
import { createQuietMcp } from '../src/hosted/quiet-mcp.js';
import {
  QUIET_CAPABILITY_HEADER,
  QUIET_CAPABILITY_META,
  quietScopes,
} from '../src/hosted/quiet-context.js';

const principal = {
  actorId: 'actor',
  audience: 'https://dispatch.example/mcp',
  expiresAt: Date.now() + 60_000,
  grantId: 'grant',
  issuer: 'https://issuer.example',
  scopes: quietScopes,
  tenantId: 'tenant',
};
const target = {
  bindingGeneration: 1,
  conversationId: 'origin',
  routeFingerprint: 'opaque',
  state: 'active' as const,
};
const destination = {
  bindingGeneration: 1,
  contractHash: 'contract',
  hostId: 'host',
  hostIncarnation: 'incarnation',
  id: 'destination',
  routeFingerprint: 'a'.repeat(64),
};
const parse = async (response: Response) => {
  const text = await response.text();
  const data = text.split('\n').findLast((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice(5) : text);
};
const post = (
  id: string,
  args: unknown,
  marker = 'A',
  capability?: string,
  token = 'token'
) =>
  new Request(principal.audience, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        _meta: {
          'com.anthropic/session': marker,
          ...(capability ? { [QUIET_CAPABILITY_META]: capability } : {}),
        },
        arguments: args,
        name: deriveMcpToolName('dispatch-hosted', id),
      },
    }),
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    method: 'POST',
  });

const fixture = () => {
  const db = new Database(':memory:');
  let code = '';
  let active = true;
  const links = createHostedSessionLinks(db, {
    deliverChallenge: (_target, value) => {
      code = value;
      return Promise.resolve();
    },
    resolveTarget: () => target,
  });
  const mailbox = createHostedCorrespondence({
    database: db,
    resolveSender: (caller, capability) => {
      try {
        return links.authorize(caller, caller.sessionMarker, capability);
      } catch {
        return null;
      }
    },
    resolveTarget: () => destination,
  });
  const mcp = createQuietMcp({
    audience: principal.audience,
    inventory: () => [],
    issuer: principal.issuer,
    links,
    mailbox,
    verifyAccessToken: (token) =>
      Promise.resolve(active && token === 'token' ? principal : null),
  });
  return {
    code: () => code,
    db,
    links,
    mailbox,
    mcp,
    revoke: () => {
      active = false;
    },
  };
};

describe('quiet authenticated MCP', () => {
  test('issues a credential outside tool content and preserves exact mailbox receipt across timeout and reconnect', async () => {
    const f = fixture();
    try {
      const linked = await parse(
        await f.mcp.fetch(
          post('hosted.session.link', { conversationId: 'origin' })
        )
      );
      expect(linked.result.isError).not.toBe(true);
      const response = await f.mcp.fetch(
        post('hosted.session.confirm', { code: f.code() })
      );
      const capability = response.headers.get(QUIET_CAPABILITY_HEADER);
      const confirm = await parse(response);
      expect(capability).toBeTruthy();
      if (!capability) {
        throw new Error('Credential response header missing');
      }
      expect(JSON.stringify(confirm)).not.toContain(capability);
      expect(JSON.stringify(confirm)).not.toContain('opaque');
      const input = {
        body: 'SYNTHETIC',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        operationKey: 'op',
        targetId: 'destination',
      };
      const sent = await parse(
        await f.mcp.fetch(post('hosted.message.send', input, 'A', capability))
      );
      const { receipt } = sent.result.structuredContent;
      expect(receipt.id).toBeTruthy();
      const timed = await parse(
        await f.mcp.fetch(
          post(
            'hosted.message.wait',
            { id: receipt.id, timeoutMs: 0 },
            'A',
            capability
          )
        )
      );
      expect(timed.result.structuredContent).toEqual({
        receipt,
        timedOut: true,
      });
      const again = await parse(
        await f.mcp.fetch(
          post('hosted.message.inspect', { id: receipt.id }, 'A', capability)
        )
      );
      expect(again.result.structuredContent.receipt.id).toBe(receipt.id);
      const copiedMarker = await parse(
        await f.mcp.fetch(post('hosted.message.inspect', { id: receipt.id }))
      );
      expect(copiedMarker.result.isError).toBe(true);
      const other = await f.mcp.fetch(
        post('hosted.message.inspect', { id: receipt.id }, 'B', capability)
      );
      const wrongSession = await parse(other);
      expect(wrongSession.result.isError).toBe(true);
      const host = {
        hostId: 'host',
        incarnation: 'incarnation',
        tenantId: 'tenant',
      };
      f.mailbox.reserve(host, receipt.id, destination);
      f.mailbox.recordReceipt(host, receipt.id, {
        localMessageId: 'local-input',
        receiptReference: 'attempt',
        state: 'accepted',
      });
      f.mailbox.recordReply(host, receipt.id, {
        body: 'ACK',
        localReplyId: 'local-reply',
        replyToLocalMessageId: 'local-input',
      });
      const recovered = await parse(
        await f.mcp.fetch(
          post(
            'hosted.message.wait',
            { id: receipt.id, timeoutMs: 0 },
            'A',
            capability
          )
        )
      );
      expect(recovered.result.structuredContent.timedOut).toBe(false);
      expect(recovered.result.structuredContent.receipt.reply.body).toBe('ACK');
      const duplicate = await parse(
        await f.mcp.fetch(post('hosted.message.send', input, 'A', capability))
      );
      expect(duplicate.result.structuredContent.receipt.id).toBe(receipt.id);
      f.revoke();
      const revoked = await f.mcp.fetch(
        post('hosted.message.inspect', { id: receipt.id }, 'A', capability)
      );
      expect(revoked.status).toBe(401);
    } finally {
      await f.mcp.close();
      f.db.close();
    }
  });
});

test('dedicated grant is restricted to its explicit current mailbox without a client capability channel', async () => {
  const db = new Database(':memory:');
  let enrolled = true;
  const resolveDedicated = () => (enrolled ? target : null);
  const links = createHostedSessionLinks(db, {
    deliverChallenge: () => Promise.resolve(),
    resolveTarget: () => target,
  });
  const mailbox = createHostedCorrespondence({
    database: db,
    resolveSender: () => resolveDedicated(),
    resolveTarget: () => destination,
  });
  const mcp = createQuietMcp({
    audience: principal.audience,
    inventory: () =>
      ['origin', 'sibling'].map((id) => ({
        actorId: principal.actorId,
        grantId: principal.grantId,
        id,
        label: id,
        state: 'available' as const,
        tenantId: principal.tenantId,
      })),
    issuer: principal.issuer,
    links,
    mailbox,
    resolveDedicatedSession: () => Promise.resolve(resolveDedicated()),
    verifyAccessToken: () =>
      Promise.resolve({
        ...principal,
        scopes: [...quietScopes, 'dispatch:inventory:read'],
      }),
  });
  try {
    for (const [operation, args] of [
      ['hosted.inventory.list', {}],
      ['hosted.inventory.get', { id: 'sibling' }],
      ['hosted.session.link', { conversationId: 'sibling' }],
    ] as const) {
      const denied = await parse(await mcp.fetch(post(operation, args)));
      expect(denied.result.isError).toBe(true);
      expect(JSON.stringify(denied)).not.toContain('sibling');
    }
    const input = {
      body: 'DEDICATED',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      operationKey: 'dedicated',
      targetId: 'destination',
    };
    const sent = await parse(
      await mcp.fetch(post('hosted.message.send', input))
    );
    const { receipt } = sent.result.structuredContent;
    expect(receipt.originConversationId).toBe('origin');
    const retry = await parse(
      await mcp.fetch(post('hosted.message.send', input, 'forged-session'))
    );
    expect(retry.result.structuredContent.receipt.id).toBe(receipt.id);
    const forged = await parse(
      await mcp.fetch(
        post('hosted.message.inspect', { actorId: 'sibling', id: receipt.id })
      )
    );
    expect(forged.result.isError).toBe(true);
    enrolled = false;
    for (const [operation, args] of [
      ['hosted.inventory.list', {}],
      ['hosted.inventory.get', { id: 'sibling' }],
      ['hosted.session.link', { conversationId: 'sibling' }],
    ] as const) {
      const denied = await parse(await mcp.fetch(post(operation, args)));
      expect(denied.result.isError).toBe(true);
      expect(JSON.stringify(denied)).not.toContain('sibling');
    }

    const removed = await parse(
      await mcp.fetch(post('hosted.message.inspect', { id: receipt.id }))
    );
    expect(removed.result.isError).toBe(true);
  } finally {
    await mcp.close();
    db.close();
  }
});

test('authored contract rejects injected identity and redacts internal errors', async () => {
  const f = fixture();
  try {
    expect(f.mcp.manifest.tools.map((tool) => tool.trailId)).toEqual([
      'hosted.inventory.get',
      'hosted.inventory.list',
      'hosted.message.inspect',
      'hosted.message.send',
      'hosted.message.wait',
      'hosted.session.confirm',
      'hosted.session.link',
      'hosted.session.renew',
    ]);
    const forged = await parse(
      await f.mcp.fetch(
        post('hosted.session.link', {
          actorId: 'other',
          conversationId: 'origin',
          tenantId: 'other',
        })
      )
    );
    expect(forged.result.isError).toBe(true);
    const unknown = await parse(
      await f.mcp.fetch(post('hosted.session.confirm', { code: 'unknown' }))
    );
    expect(unknown.result.isError).toBe(true);
    expect(JSON.stringify(unknown)).not.toContain('wrong_caller');
    expect(JSON.stringify(f.mcp.manifest)).not.toContain(
      'dispatch/sessionCapability'
    );
    const waitDefinition = f.mcp.manifest.tools.find(
      (tool) => tool.trailId === 'hosted.message.wait'
    );
    expect(JSON.stringify(waitDefinition?.inputSchema)).toContain('10000');
    const tooLong = await parse(
      await f.mcp.fetch(
        post('hosted.message.wait', { id: 'receipt', timeoutMs: 10_001 })
      )
    );
    expect(tooLong.result.isError).toBe(true);
    const origin = post('hosted.session.link', { conversationId: 'origin' });
    origin.headers.set('origin', 'https://other.example');
    const denied = await f.mcp.fetch(origin);
    expect(denied.status).toBe(403);
    await denied.text();
  } finally {
    await f.mcp.close();
    f.db.close();
  }
});

test('a batch reserves one credential header before consuming any second proof', async () => {
  const f = fixture();
  const db = new Database(':memory:');
  const codes = new Map<string, string>();
  const links = createHostedSessionLinks(db, {
    deliverChallenge: (selected, code) => {
      codes.set(selected.conversationId, code);
      return Promise.resolve();
    },
    resolveTarget: (_principal, conversationId) => ({
      ...target,
      conversationId,
      routeFingerprint: conversationId,
    }),
  });
  const mcp = createQuietMcp({
    audience: principal.audience,
    inventory: () => [],
    issuer: principal.issuer,
    links,
    mailbox: f.mailbox,
    verifyAccessToken: () => Promise.resolve(principal),
  });
  try {
    await links.begin(principal, 'A', 'first');
    await links.begin(principal, 'A', 'second');
    const first = post('hosted.session.confirm', { code: codes.get('first') });
    const second = post('hosted.session.confirm', {
      code: codes.get('second'),
    });
    const batch = new Request(principal.audience, {
      body: JSON.stringify([
        await first.json(),
        { ...(await second.json()), id: 2 },
      ]),
      headers: first.headers,
      method: 'POST',
    });
    const response = await mcp.fetch(batch);
    const body = await response.text();
    const events = body
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => JSON.parse(line.slice(5)));
    const results = events.length ? events.flat() : JSON.parse(body);
    expect(response.headers.get(QUIET_CAPABILITY_HEADER)).toBeTruthy();
    expect(
      results.filter(
        (item: { result: { isError?: boolean } }) => item.result.isError
      ).length
    ).toBe(1);
    const consumed = db
      .query<{ count: number }, []>(
        'SELECT COUNT(*) AS count FROM hosted_session_links WHERE consumed=1'
      )
      .get();
    expect(consumed?.count).toBe(1);
    const retry = await mcp.fetch(
      post('hosted.session.confirm', { code: codes.get('second') })
    );
    expect(retry.headers.get(QUIET_CAPABILITY_HEADER)).toBeTruthy();
    await retry.text();
  } finally {
    await mcp.close();
    await f.mcp.close();
    db.close();
    f.db.close();
  }
});

test('send requires receipt-read scope because an idempotent retry may return a stored reply', async () => {
  const f = fixture();
  let admissions = 0;
  const mcp = createQuietMcp({
    audience: principal.audience,
    inventory: () => [],
    issuer: principal.issuer,
    links: f.links,
    mailbox: {
      ...f.mailbox,
      admit(...args) {
        admissions += 1;
        return f.mailbox.admit(...args);
      },
    },
    resolveDedicatedSession: () => Promise.resolve(target),
    verifyAccessToken: () =>
      Promise.resolve({ ...principal, scopes: ['dispatch:message:send'] }),
  });
  try {
    const sent = await mcp.fetch(
      post('hosted.message.send', {
        body: 'SYNTHETIC',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        operationKey: 'scope',
        targetId: 'destination',
      })
    );
    expect(sent.status).toBe(403);
    expect(sent.headers.get('www-authenticate')).toContain(
      'insufficient_scope'
    );
    expect(sent.headers.get('www-authenticate')).toContain(
      'dispatch:message:read'
    );
    await sent.text();
    expect(admissions).toBe(0);
  } finally {
    await mcp.close();
    await f.mcp.close();
    f.db.close();
  }
});

test('a purge during final authorization withholds the buffered body and retries return an explicit expiry', async () => {
  const db = new Database(':memory:');
  let now = Date.now();
  let armed = false;
  const links = createHostedSessionLinks(db, {
    deliverChallenge: () => Promise.resolve(),
    resolveTarget: () => target,
  });
  const mailbox = createHostedCorrespondence({
    database: db,
    now: () => now,
    resolveSender: () => target,
    resolveTarget: () => destination,
  });
  const mcp = createQuietMcp({
    audience: principal.audience,
    inventory: () => [],
    issuer: principal.issuer,
    links,
    mailbox: {
      ...mailbox,
      wait: async (...args) => {
        const result = await mailbox.wait(...args);
        armed = true;
        return result;
      },
    },
    resolveDedicatedSession: () => {
      if (armed) {
        armed = false;
        now += 86_430_000;
        mailbox.purgeExpired();
      }
      return Promise.resolve(target);
    },
    verifyAccessToken: () => Promise.resolve(principal),
  });
  try {
    const input = {
      body: 'sensitive-held-content',
      expiresAt: new Date(now + 30_000).toISOString(),
      operationKey: 'sensitive-key',
      targetId: destination.id,
    };
    const sent = await parse(
      await mcp.fetch(post('hosted.message.send', input))
    );
    const { id } = sent.result.structuredContent.receipt;
    const pending = await mcp.fetch(
      post('hosted.message.wait', { id, timeoutMs: 0 })
    );
    expect(pending.status).toBe(401);
    expect(await pending.text()).not.toContain('sensitive-');
    for (const [operation, args] of [
      ['send', input],
      ['inspect', { id }],
      ['wait', { id, timeoutMs: 0 }],
    ] as const) {
      const denied = await parse(
        await mcp.fetch(post(`hosted.message.${operation}`, args))
      );
      expect(denied.result.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain('result_expired');
      expect(JSON.stringify(denied)).not.toContain('sensitive-');
    }
    const other = await parse(
      await mcp.fetch(post('hosted.message.inspect', { id: 'missing' }))
    );
    expect(JSON.stringify(other)).not.toContain('result_expired');
  } finally {
    await mcp.close();
    db.close();
  }
});
