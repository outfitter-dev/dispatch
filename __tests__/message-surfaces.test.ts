import { describe, expect, test } from 'bun:test';

import { createCliHarness } from '@ontrails/testing/cli';

import { setupMessaging } from './message-surface-fixture.js';
import { operatorMessagingApp } from '../src/trails/operator-messaging.js';
import { operatorPermit } from './operator-permit-fixture.js';

describe('operator messaging trails', () => {
  test('share send, inbox, show, read, reply, and acknowledgment behavior', async () => {
    const context = setupMessaging();
    const cli = createCliHarness({
      ctx: { permit: operatorPermit },
      graph: operatorMessagingApp,
      resources: { 'store.identity': context.services.identityStore },
    });
    const sent = await cli.run(
      `message send --actor-id ${context.senderId} --operator-reference operator/test --recipient-reference recipient --body hello --idempotency-key send-1`
    );
    expect(sent.exitCode).toBe(0);
    expect(sent.json).toMatchObject({
      message: { senderActorId: context.senderId },
    });
    const persisted = context.services.inboxStore
      .listInbox(context.recipientId)
      .unwrap()
      .at(0);
    if (persisted === undefined) {
      throw new Error(
        'Expected the shared identity database to contain a message'
      );
    }

    const listed = await cli.run(
      `inbox list --actor-id ${context.recipientId} --operator-reference operator/test`
    );
    expect(listed.exitCode).toBe(0);
    expect(listed.json).toMatchObject({
      messages: [{ id: persisted.id }],
      nextCursor: null,
    });

    const shown = await cli.run(
      `message show --actor-id ${context.senderId} --operator-reference operator/test --message-id ${persisted.id}`
    );
    expect(shown.exitCode).toBe(0);
    expect(shown.json).toMatchObject({ facts: [], message: { body: 'hello' } });

    for (const command of ['read', 'ack']) {
      const result = await cli.run(
        `message ${command} --actor-id ${context.recipientId} --operator-reference operator/test --message-id ${persisted.id}`
      );
      expect(result.exitCode).toBe(0);
      expect(result.json).toMatchObject({
        fact: { factType: command, provenance: { kind: 'operator' } },
      });
    }

    const replied = await cli.run(
      `message reply --actor-id ${context.recipientId} --operator-reference operator/test --message-id ${persisted.id} --body response --idempotency-key reply-1`
    );
    expect(replied.exitCode).toBe(0);
    expect(replied.json).toMatchObject({
      message: { replyTo: persisted.id },
    });
    context.services.identityStore.close();
  });
});

describe('operator attempt evidence', () => {
  test('returns notification, reconciliation, and retry evidence', async () => {
    const context = setupMessaging();
    const message = context.services.inboxStore
      .send({
        activation: 'request_delivery',
        body: 'deliver me',
        hostId: context.hostId,
        idempotencyKey: 'delivery-message',
        recipientReference: 'recipient',
        senderActorId: context.senderId,
      })
      .unwrap();
    const attempt = context.services.inboxStore
      .reserveAttempt({
        idempotencyKey: 'attempt-key',
        messageId: message.id,
        scope: 'test-worker',
      })
      .unwrap();
    context.services.inboxStore.beginSubmission(attempt.id).unwrap();
    context.services.inboxStore
      .claimDeliveryNotification({
        attemptId: attempt.id,
        attemptScope: attempt.attemptScope,
        bindingGeneration: attempt.bindingGeneration,
        matchesMessage: (candidate) => candidate.id === message.id,
        profileKey: attempt.profileKey,
        provider: attempt.provider,
        targetActorId: attempt.targetActorId,
        targetNativeConversationId: attempt.targetNativeConversationId,
      })
      .unwrap();
    context.services.inboxStore
      .recordUnknown({ attemptId: attempt.id, reason: 'timeout' })
      .unwrap();
    const cli = createCliHarness({
      ctx: { permit: operatorPermit },
      graph: operatorMessagingApp,
      resources: { 'store.identity': context.services.identityStore },
    });
    const reconcile = await cli.run(
      `attempt reconcile --actor-id ${context.senderId} --operator-reference operator/reconcile --attempt-id ${attempt.id} --result unknown`
    );
    expect(reconcile.exitCode).toBe(0);
    const retry = await cli.run(
      `attempt retry-allow --actor-id ${context.senderId} --operator-reference operator/retry --attempt-id ${attempt.id}`
    );
    expect(retry.exitCode).toBe(0);
    const shown = await cli.run(
      `attempt show --actor-id ${context.senderId} --operator-reference operator/inspect --attempt-id ${attempt.id}`
    );
    expect(shown.exitCode).toBe(0);
    expect(shown.json).toMatchObject({
      attempt: { id: attempt.id, status: 'unknown' },
      evidence: {
        deliveryNotification: {
          kind: 'actual_dispatch',
          scope: 'test-worker',
        },
        reconciliations: [
          { provenance: { kind: 'operator' }, result: 'unknown' },
        ],
        retryDisposition: { provenance: { kind: 'operator' } },
      },
    });
    context.services.identityStore.close();
  });
});
