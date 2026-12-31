import { expect, test } from 'bun:test';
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
  audience: 'https://quiet.example/mcp',
  expiresAt: Date.now() + 60_000,
  grantId: 'grant',
  issuer: 'https://issuer.example',
  scopes: quietScopes,
  tenantId: 'tenant',
};
const auth = {
  audience: principal.audience,
  inventory: () => [],
  issuer: principal.issuer,
  verifyAccessToken: () => Promise.resolve(principal),
};
const post = (operation: string, args: unknown, capability?: string) =>
  new Request(principal.audience, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        _meta: {
          'com.anthropic/session': 'thread',
          ...(capability ? { [QUIET_CAPABILITY_META]: capability } : {}),
        },
        arguments: args,
        name: deriveMcpToolName('dispatch-hosted', operation),
      },
    }),
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: 'Bearer synthetic',
      'content-type': 'application/json',
    },
    method: 'POST',
  });
const parse = async (response: Response) => {
  const body = await response.text();
  const data = body.split('\n').findLast((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice(5) : body);
};
const services = (clock?: () => number) => {
  const db = new Database(':memory:');
  let code = '';
  const links = createHostedSessionLinks(db, {
    clock,
    deliverChallenge: (_target, value) => {
      code = value;
      return Promise.resolve();
    },
    resolveTarget: () => ({
      bindingGeneration: 1,
      conversationId: 'origin',
      routeFingerprint: 'a'.repeat(64),
      state: 'active',
    }),
  });
  const mailbox = createHostedCorrespondence({
    database: db,
    resolveSender: (caller, capability) =>
      links.authorize(caller, caller.sessionMarker, capability),
    resolveTarget: () => ({
      bindingGeneration: 1,
      contractHash: 'contract',
      hostId: 'host',
      hostIncarnation: 'incarnation',
      id: 'target',
      routeFingerprint: 'b'.repeat(64),
    }),
  });
  return { code: () => code, db, links, mailbox };
};

test('shutdown during bearer verification refuses dispatch after the verifier completes', async () => {
  const s = services();
  const started = Promise.withResolvers<boolean>();
  const verification = Promise.withResolvers<typeof principal>();
  const mcp = createQuietMcp({
    ...auth,
    links: s.links,
    mailbox: s.mailbox,
    verifyAccessToken: () => {
      started.resolve(true);
      return verification.promise;
    },
  });
  try {
    const pending = mcp.fetch(
      post('hosted.session.link', { conversationId: 'origin' })
    );
    await started.promise;
    await mcp.close();
    verification.resolve(principal);
    const response = await pending;
    expect(response.status).toBe(503);
    const proofs = s.db
      .query<{ count: number }, []>(
        'SELECT COUNT(*) AS count FROM hosted_session_links'
      )
      .get();
    expect(proofs?.count).toBe(0);
  } finally {
    await mcp.close();
    s.db.close();
  }
});

test('an OAuth expiry after confirmation recovers through explicit operator revocation and fresh proof', async () => {
  const s = services();
  let expired = false;
  let expireOnConfirm = true;
  const mcp = createQuietMcp({
    ...auth,
    links: {
      ...s.links,
      confirm(...args) {
        const confirmed = s.links.confirm(...args);
        if (expireOnConfirm) {
          expired = true;
        }
        return confirmed;
      },
    },
    mailbox: s.mailbox,
    verifyAccessToken: () =>
      Promise.resolve({
        ...principal,
        expiresAt: expired ? Date.now() - 1 : Date.now() + 60_000,
      }),
  });
  try {
    const linked = await parse(
      await mcp.fetch(post('hosted.session.link', { conversationId: 'origin' }))
    );
    const first = await mcp.fetch(
      post('hosted.session.confirm', { code: s.code() })
    );
    expect(first.status).toBe(401);
    expect(first.headers.get(QUIET_CAPABILITY_HEADER)).toBeNull();
    await first.text();
    expired = false;
    expireOnConfirm = false;
    const replay = await parse(
      await mcp.fetch(post('hosted.session.confirm', { code: s.code() }))
    );
    expect(replay.result.isError).toBe(true);
    s.links.operator.revokeLink(
      linked.result.structuredContent.id,
      'test/lost-confirmation'
    );
    const fresh = await parse(
      await mcp.fetch(post('hosted.session.link', { conversationId: 'origin' }))
    );
    expect(fresh.result.structuredContent.id).not.toBe(
      linked.result.structuredContent.id
    );
    const confirmed = await mcp.fetch(
      post('hosted.session.confirm', { code: s.code() })
    );
    const capability = confirmed.headers.get(QUIET_CAPABILITY_HEADER);
    expect(capability).toBeTruthy();
    const body = await confirmed.text();
    if (!capability) {
      throw new Error('credential missing');
    }
    expect(body).not.toContain(capability);
  } finally {
    await mcp.close();
    s.db.close();
  }
});

test('revoking a shared session while its reply is buffered prevents release', async () => {
  const s = services();
  const mcp = createQuietMcp({ ...auth, links: s.links, mailbox: s.mailbox });
  try {
    const linked = await parse(
      await mcp.fetch(post('hosted.session.link', { conversationId: 'origin' }))
    );
    const confirmation = await mcp.fetch(
      post('hosted.session.confirm', { code: s.code() })
    );
    const capability = confirmation.headers.get(QUIET_CAPABILITY_HEADER);
    await confirmation.text();
    if (!capability) {
      throw new Error('credential missing');
    }
    const sent = await parse(
      await mcp.fetch(
        post(
          'hosted.message.send',
          {
            body: 'INPUT',
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            operationKey: 'reply',
            targetId: 'target',
          },
          capability
        )
      )
    );
    const { receipt } = sent.result.structuredContent;
    const host = {
      hostId: 'host',
      incarnation: 'incarnation',
      tenantId: 'tenant',
    };
    s.mailbox.reserve(host, receipt.id, receipt.target);
    s.mailbox.recordReceipt(host, receipt.id, {
      localMessageId: 'local',
      receiptReference: 'attempt',
      state: 'accepted',
    });
    s.mailbox.recordReply(host, receipt.id, {
      body: 'BUFFERED_PRIVATE',
      localReplyId: 'reply',
      replyToLocalMessageId: 'local',
    });
    const original = s.mailbox.wait;
    s.mailbox.wait = async (...args) => {
      const result = await original(...args);
      s.links.operator.revokeLink(
        linked.result.structuredContent.id,
        'test/revoke-buffered'
      );
      return result;
    };
    const response = await mcp.fetch(
      post('hosted.message.wait', { id: receipt.id, timeoutMs: 0 }, capability)
    );
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('BUFFERED_PRIVATE');
  } finally {
    await mcp.close();
    s.db.close();
  }
});

test('OAuth revocation after protocol admission is checked again before a write executes', async () => {
  const s = services();
  let verifications = 0;
  let admissions = 0;
  const mailbox = createHostedCorrespondence({
    database: s.db,
    resolveSender: () => ({
      bindingGeneration: 1,
      conversationId: 'origin',
      routeFingerprint: 'origin',
    }),
    resolveTarget: () => ({
      bindingGeneration: 1,
      contractHash: 'contract',
      hostId: 'host',
      hostIncarnation: 'incarnation',
      id: 'target',
      routeFingerprint: 'b'.repeat(64),
    }),
  });
  const mcp = createQuietMcp({
    ...auth,
    links: s.links,
    mailbox: {
      ...mailbox,
      admit(...args) {
        admissions += 1;
        return mailbox.admit(...args);
      },
    },
    resolveDedicatedSession: () =>
      Promise.resolve({
        bindingGeneration: 1,
        conversationId: 'origin',
        routeFingerprint: 'origin',
      }),
    verifyAccessToken: () => {
      verifications += 1;
      return Promise.resolve(verifications < 3 ? principal : null);
    },
  });
  try {
    const response = await mcp.fetch(
      post('hosted.message.send', {
        body: 'INPUT',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        operationKey: 'revoked',
        targetId: 'target',
      })
    );
    expect(response.status).toBe(401);
    expect(admissions).toBe(0);
    await response.text();
  } finally {
    await mcp.close();
    s.db.close();
  }
});

test('an expired credential requires fresh native proof and can recover through the public tools', async () => {
  let now = Date.now();
  const s = services(() => now);
  const mcp = createQuietMcp({ ...auth, links: s.links, mailbox: s.mailbox });
  try {
    const first = await parse(
      await mcp.fetch(post('hosted.session.link', { conversationId: 'origin' }))
    );
    const spentCode = s.code();
    const confirmed = await mcp.fetch(
      post('hosted.session.confirm', { code: spentCode })
    );
    const old = confirmed.headers.get(QUIET_CAPABILITY_HEADER);
    await confirmed.text();
    if (!old) {
      throw new Error('credential missing');
    }
    now += 3_600_001;
    const renewal = await parse(
      await mcp.fetch(post('hosted.session.renew', {}, old))
    );
    expect(renewal.result.isError).toBe(true);
    const replay = await parse(
      await mcp.fetch(post('hosted.session.confirm', { code: spentCode }))
    );
    expect(replay.result.isError).toBe(true);
    const fresh = await parse(
      await mcp.fetch(
        post('hosted.session.link', { conversationId: 'origin' }, old)
      )
    );
    expect(fresh.result.structuredContent.id).not.toBe(
      first.result.structuredContent.id
    );
    const response = await mcp.fetch(
      post('hosted.session.confirm', { code: s.code() }, old)
    );
    const capability = response.headers.get(QUIET_CAPABILITY_HEADER);
    await response.text();
    expect(capability).toBeTruthy();
    expect(capability).not.toBe(old);
  } finally {
    await mcp.close();
    s.db.close();
  }
});
