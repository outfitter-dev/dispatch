import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import { quietResponseAuthorized } from '../src/hosted/quiet-response.js';
import { setup } from './local-correspondence-fixture.js';

const caller = {
  actorId: 'owner',
  grantId: 'grant',
  sessionMarker: 'hint',
  tenantId: 'tenant',
};

test('a lost reply upload acknowledgment retries the saved reply once across both restarts', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    const admitted = await context.adapter.admit(envelope);
    await context.adapter.flush();
    context.inbox
      .reply({
        body: 'one logical reply',
        idempotencyKey: 'first',
        messageId: admitted.localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'synthetic' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    context.controls.replyAnswerLost = true;
    await context.adapter.flush();
    const committed = context.inspect(id).reply;
    expect(committed?.body).toBe('one logical reply');
    expect(context.adapter.inspect(id)?.replyUploaded).toBe(false);
    const restore = context.backUpRemote();
    restore();
    const restarted = context.reopen();
    await restarted.flush();
    await restarted.flush();
    expect(context.inspect(id).reply).toEqual(committed);
    expect(restarted.inspect(id)?.replyUploaded).toBe(true);
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.controls.replyAttempts).toBe(2);
  } finally {
    context.close();
  }
});
const host = {
  hostId: 'studio',
  incarnation: 'one',
  tenantId: caller.tenantId,
};
const origin = {
  bindingGeneration: 1,
  conversationId: 'coordinator',
  routeFingerprint: 'original',
};
const target = {
  bindingGeneration: 7,
  contractHash: 'contract',
  hostId: host.hostId,
  hostIncarnation: host.incarnation,
  id: 'recipient',
  routeFingerprint: 'a'.repeat(64),
};
const input = () => ({
  body: 'synthetic',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  operationKey: 'same-key',
  targetId: target.id,
});

test('replacing the coordinator never transfers a private receipt, retry or pending wait', async () => {
  const database = new Database(':memory:');
  let current = origin;
  const start = () =>
    createHostedCorrespondence({
      database,
      resolveSender: () => current,
      resolveTarget: () => target,
    });
  try {
    const original = start();
    const request = input();
    const { id } = original.admit(caller, 'original', request);
    const wait = original.wait(caller, 'original', id, 90);
    current = { ...origin, bindingGeneration: 2 };
    await expect(wait).rejects.toThrow('operation_unavailable');
    const reopened = start();
    for (const replacement of [
      { ...origin, bindingGeneration: 2 },
      { ...origin, routeFingerprint: 'recycled' },
    ]) {
      current = replacement;
      expect(() => reopened.inspect(caller, 'replacement', id)).toThrow(
        'operation_unavailable'
      );
      expect(() => reopened.admit(caller, 'replacement', request)).toThrow(
        'operation_unavailable'
      );
      expect(reopened.matchesOrigin(id, current)).toBe(false);
    }
    const next = reopened.admit(caller, 'replacement', {
      ...request,
      operationKey: 'new',
    });
    expect(next.id).not.toBe(id);
    expect(reopened.matchesOrigin(next.id, current)).toBe(true);
    expect(() => reopened.inspect(caller, 'replacement', id)).toThrow(
      'operation_unavailable'
    );
    current = origin;
    expect(reopened.inspect(caller, 'renewed', id).id).toBe(id);
    expect(() => reopened.inspect(caller, 'renewed', next.id)).toThrow(
      'operation_unavailable'
    );
    database.run(
      'DELETE FROM hosted_correspondence_origins WHERE operation_id = ?',
      [id]
    );
    expect(() => reopened.inspect(caller, 'renewed', id)).toThrow(
      'operation_unavailable'
    );
    expect(() => reopened.admit(caller, 'renewed', request)).toThrow(
      'operation_unavailable'
    );
  } finally {
    database.close();
  }
});

test('a late old-generation reply settles its own admission once and never the new generation', () => {
  const database = new Database(':memory:');
  let destination = target;
  const start = () =>
    createHostedCorrespondence({
      database,
      resolveSender: () => origin,
      resolveTarget: () => destination,
    });
  try {
    const service = start();
    const admit = (operationKey: string) => {
      const receipt = service.admit(caller, 'proof', {
        ...input(),
        operationKey,
      });
      service.reserve(host, receipt.id, receipt.target);
      service.recordReceipt(host, receipt.id, {
        localMessageId: operationKey,
        receiptReference: 'provider',
        state: 'accepted',
      });
      return receipt.id;
    };
    const old = admit('old');
    destination = {
      ...target,
      bindingGeneration: 8,
      routeFingerprint: 'b'.repeat(64),
    };
    const fresh = admit('new');
    const reply = {
      body: 'reply for old',
      localReplyId: 'reply',
      replyToLocalMessageId: 'old',
    };
    service.recordReply(host, old, reply);
    const reopened = start();
    expect(reopened.recordReply(host, old, reply).reply).toEqual(reply);
    expect(() => reopened.recordReply(host, fresh, reply)).toThrow(
      'reply_lineage_mismatch'
    );
    expect(() =>
      reopened.recordReply(host, fresh, {
        ...reply,
        replyToLocalMessageId: 'new',
      })
    ).toThrow('reply_conflict');
    expect(
      reopened.inspect(caller, 'renewed', old).target.bindingGeneration
    ).toBe(7);
    expect(reopened.inspect(caller, 'renewed', fresh).reply).toBeNull();
    expect(reopened.pending(host, 10)).toHaveLength(0);
  } finally {
    database.close();
  }
});

test('the final response check refuses a dedicated mailbox rebound during dispatch', async () => {
  const principal = {
    ...caller,
    audience: 'https://fixture.test/mcp',
    expiresAt: Date.now() + 60_000,
    issuer: 'https://issuer.test',
    scopes: [],
  };
  const result = await quietResponseAuthorized(
    () => Promise.resolve(principal),
    'Bearer synthetic',
    principal,
    () => Promise.resolve({ ...origin, bindingGeneration: 2 }),
    origin,
    []
  );
  expect(result).toBe(false);
});
