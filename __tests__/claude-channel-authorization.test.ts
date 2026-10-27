import { afterEach, describe, expect, test } from 'bun:test';

import { authorizeClaudeChannelDelivery } from '../src/delivery/claude-channel-authorization.js';
import {
  CLAUDE_DELIVERY_ATTEMPT_SCOPE,
  formatClaudeDeliveryContent,
} from '../src/delivery/claude.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import type { ClaudeChannelDeliveryRequest } from '../src/providers/claude-channel-protocol.js';
import type { IdentityStore } from '../src/store/identity/store.js';

const stores: IdentityStore[] = [];

const fixture = () => {
  let identitySequence = 0;
  const identity = openIdentityStore(':memory:', {
    clock: () => '2026-10-26T23:00:00.000Z',
    idGenerator: (kind) => {
      identitySequence += 1;
      return `${kind}_${String(identitySequence).padStart(26, '0')}`;
    },
  }).unwrap();
  stores.push(identity);
  const station = identity.ensureStation({ name: 'Studio' }).unwrap();
  const sender = identity
    .registerConversation({
      nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad650',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    })
    .unwrap().conversation;
  const nativeSessionId = '42cf4487-c0e8-4def-8d0e-8fdabd028286';
  const recipient = identity
    .registerConversation({
      nativeConversationId: nativeSessionId,
      profileKey: 'default',
      provider: 'claude',
      stationId: station.id,
    })
    .unwrap().conversation;
  identity
    .bindRuntime({
      authority: 'manage',
      conversationId: recipient.id,
      expectedGeneration: 0,
      nativeConversationId: nativeSessionId,
      profileKey: 'default',
      provider: 'claude',
      stationId: station.id,
    })
    .unwrap();
  const inbox = createInboxStore(identity, {
    attemptIdGenerator: () => 'attempt-1',
    clock: () => '2026-10-26T23:00:00.000Z',
    messageIdGenerator: () => 'message-1',
  }).unwrap();
  const message = inbox
    .send({
      activation: 'request_delivery',
      body: 'Review the stored request.',
      idempotencyKey: 'message-key',
      recipientProvider: 'claude',
      recipientReference: recipient.id,
      senderActorId: sender.id,
      stationId: station.id,
    })
    .unwrap();
  const attempt = inbox
    .reserveAttempt({
      idempotencyKey: 'delivery-key',
      messageId: message.id,
      scope: CLAUDE_DELIVERY_ATTEMPT_SCOPE,
    })
    .unwrap();
  const request: ClaudeChannelDeliveryRequest = {
    content: formatClaudeDeliveryContent(message),
    deliveryId: attempt.id,
    nativeSessionId,
    ownerGeneration: 1,
    ownerId: recipient.id,
  };
  return { attempt, inbox, request };
};

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

describe('Claude channel ledger authorization', () => {
  test('authorizes only the exact submitting attempt and canonical stored content', () => {
    const state = fixture();
    expect(authorizeClaudeChannelDelivery(state.inbox, state.request)).toBe(
      false
    );

    state.inbox.beginSubmission(state.attempt.id).unwrap();
    expect(authorizeClaudeChannelDelivery(state.inbox, state.request)).toBe(
      true
    );

    for (const request of [
      { ...state.request, deliveryId: 'unknown-attempt' },
      { ...state.request, content: `${state.request.content}\ntampered` },
      { ...state.request, ownerId: 'rs_99999999999999999999999999' },
      {
        ...state.request,
        nativeSessionId: 'a0078969-d499-46b9-8ea8-2cd5a69b4029',
      },
      {
        ...state.request,
        ownerGeneration: state.request.ownerGeneration + 1,
      },
    ]) {
      expect(authorizeClaudeChannelDelivery(state.inbox, request)).toBe(false);
    }
  });

  test('rejects an attempt after it leaves submitting', () => {
    const state = fixture();
    state.inbox.beginSubmission(state.attempt.id).unwrap();
    state.inbox
      .recordAcceptedPending({
        attemptId: state.attempt.id,
        receiptId: 'claude-channel:attempt-1',
      })
      .unwrap();

    expect(authorizeClaudeChannelDelivery(state.inbox, state.request)).toBe(
      false
    );
  });
});
