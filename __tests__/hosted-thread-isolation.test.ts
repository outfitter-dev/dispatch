import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveMcpToolName } from '@ontrails/core';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import { createHostedSessionLinks } from '../src/hosted/session-links.js';
import { createQuietMcp } from '../src/hosted/quiet-mcp.js';
import {
  QUIET_CAPABILITY_HEADER,
  QUIET_CAPABILITY_META,
  QUIET_READ_SCOPE,
  QUIET_SEND_SCOPE,
} from '../src/hosted/quiet-context.js';

const principal = {
  actorId: 'actor',
  audience: 'https://dispatch.example/mcp',
  expiresAt: Date.now() + 120_000,
  grantId: 'shared',
  issuer: 'https://issuer.example/api/auth',
  scopes: [QUIET_READ_SCOPE, QUIET_SEND_SCOPE],
  tenantId: 'tenant',
};
const host = {
  hostId: 'private-host',
  incarnation: 'private-incarnation',
  tenantId: principal.tenantId,
};
const target = {
  bindingGeneration: 1,
  contractHash: 'private-contract',
  hostId: host.hostId,
  hostIncarnation: host.incarnation,
  id: 'target',
  routeFingerprint: 'a'.repeat(64),
};
interface Proof {
  marker: string;
  capability?: string;
}

const open = (path: string) => {
  const database = new Database(path);
  let code = '';
  const links = createHostedSessionLinks(database, {
    deliverChallenge: (_target, value) => {
      code = value;
      return Promise.resolve();
    },
    resolveTarget: (_principal, conversationId) => ({
      bindingGeneration: 1,
      conversationId,
      routeFingerprint: `route-${conversationId}`,
      state: 'active',
    }),
  });
  const mailbox = createHostedCorrespondence({
    database,
    resolveSender: (caller, capability) =>
      links.authorize(caller, caller.sessionMarker, capability),
    resolveTarget: (_caller, id) => (id === target.id ? target : null),
  });
  const mcp = createQuietMcp({
    audience: principal.audience,
    connector: 'correspondence',
    inventory: () => [],
    issuer: principal.issuer,
    links,
    mailbox,
    verifyAccessToken: () => Promise.resolve(principal),
  });
  return {
    async close() {
      await mcp.close();
      database.close();
    },
    async link(marker: string) {
      const origin = `private-origin-${marker}`;
      await links.begin(principal, marker, origin);
      const { capability } = links.confirm(principal, marker, code);
      return { capability, marker, origin };
    },
    mailbox,
    post({ marker, capability }: Proof, operation: string, args: unknown) {
      return mcp.fetch(
        new Request(principal.audience, {
          body: JSON.stringify({
            id: 1,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: {
              _meta: {
                'com.anthropic/session': marker,
                [QUIET_CAPABILITY_META]: capability,
              },
              arguments: args,
              name: deriveMcpToolName(
                'dispatch-hosted',
                `hosted.message.${operation}`
              ),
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
    },
  };
};

test('two linked threads on one grant recover only their own replies after lost responses and restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-threads-'));
  const path = join(root, 'mailbox.sqlite');
  const input = {
    body: 'private-message',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    operationKey: 'same-key',
    targetId: target.id,
  };
  let fixture = open(path);
  try {
    const a = await fixture.link('a');
    const b = await fixture.link('b');
    // Lose both client responses. Only the host sees the original operation IDs.
    for (const proof of [a, b]) {
      const response = await fixture.post(proof, 'send', input);
      expect(response.status).toBe(200);
      await response.body?.cancel();
    }
    const { mailbox } = fixture;
    const pending = mailbox.pending(host, 10);
    expect(pending.map(({ receipt }) => receipt.originConversationId)).toEqual([
      a.origin,
      b.origin,
    ]);
    const [left, right] = pending;
    if (!left || !right) {
      throw new Error('Missing original admissions');
    }
    expect(left.receipt.id).not.toBe(right.receipt.id);
    const threads = [
      { ...a, id: left.receipt.id, other: b },
      { ...b, id: right.receipt.id, other: a },
    ];
    for (const { id, marker } of threads) {
      mailbox.reserve(host, id, target);
      mailbox.recordReceipt(host, id, {
        localMessageId: `private-input-${marker}`,
        receiptReference: `private-attempt-${marker}`,
        state: 'accepted',
      });
    }
    for (const { id, marker, other } of threads) {
      const reply = {
        body: `answer-${marker}`,
        localReplyId: `private-reply-${marker}`,
        replyToLocalMessageId: `private-input-${marker}`,
      };
      expect(() =>
        mailbox.recordReply(host, id, {
          ...reply,
          replyToLocalMessageId: `private-input-${other.marker}`,
        })
      ).toThrow('reply_lineage_mismatch');
      mailbox.recordReply(host, id, reply);
    }

    await fixture.close();
    fixture = open(path);
    const call = async (proof: Proof, operation: string, args: unknown) => {
      const response = await fixture.post(proof, operation, args);
      expect(response.headers.has(QUIET_CAPABILITY_HEADER)).toBe(false);
      const text = await response.text();
      expect(text.includes(a.capability) || text.includes(b.capability)).toBe(
        false
      );
      expect(text).not.toMatch(/private-|routeFingerprint/);
      const event = text
        .split('\n')
        .findLast((line) => line.startsWith('data:'));
      return JSON.parse(event ? event.slice(5) : text).result;
    };
    for (const thread of threads) {
      const { id, marker, other } = thread;
      for (const [operation, args] of [
        ['send', input],
        ['inspect', { id }],
        ['wait', { id, timeoutMs: 0 }],
      ] as const) {
        const result = await call(thread, operation, args);
        expect(result.structuredContent.receipt).toMatchObject({
          id,
          reply: { body: `answer-${marker}` },
        });
        expect(JSON.stringify(result)).not.toContain(`answer-${other.marker}`);
      }
      for (const proof of [
        other,
        { marker },
        { capability: other.capability, marker },
        { capability: thread.capability, marker: other.marker },
      ]) {
        for (const [operation, args] of [
          ['inspect', { id }],
          ['wait', { id, timeoutMs: 0 }],
        ] as const) {
          const denied = await call(proof, operation, args);
          expect(denied.isError).toBe(true);
          expect(JSON.stringify(denied)).not.toContain('answer-');
        }
      }
    }

    for (const extra of [
      'actorId',
      'originConversationId',
      'coordinatorId',
      'reply',
    ]) {
      const denied = await call(a, 'send', {
        ...input,
        operationKey: extra,
        [extra]: 'forged',
      });
      expect(denied.isError).toBe(true);
    }
    const forged = await call(b, 'reply', {
      body: 'forged',
      id: left.receipt.id,
    });
    expect(forged.isError).toBe(true);
    expect(fixture.mailbox.pending(host, 10)).toHaveLength(0);
  } finally {
    await fixture.close();
    rmSync(root, { force: true, recursive: true });
  }
});
