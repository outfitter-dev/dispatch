import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { authorizeClaudeChannelDelivery } from '../src/delivery/claude-channel-authorization.js';
import {
  CLAUDE_DELIVERY_ATTEMPT_SCOPE,
  formatClaudeDeliveryContent,
} from '../src/delivery/claude.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { submitClaudeChannel } from '../src/providers/claude-channel-client.js';
import { startClaudeChannelBridge } from '../src/providers/claude-channel.js';
import type { ClaudeChannelBridge } from '../src/providers/claude-channel.js';
import type { ClaudeChannelDeliveryRequest } from '../src/providers/claude-channel-protocol.js';
import type { IdentityStore } from '../src/store/identity/store.js';

const stores: IdentityStore[] = [];
const bridges: ClaudeChannelBridge[] = [];
const directories: string[] = [];

const fixture = (database = ':memory:') => {
  let identitySequence = 0;
  const identity = openIdentityStore(database, {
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
  return { attempt, identity, inbox, request };
};

const temporaryPath = (name: string): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-claude-claim-'));
  directories.push(directory);
  chmodSync(directory, 0o700);
  return join(directory, name);
};

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    await bridge.stop();
  }
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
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
    expect(authorizeClaudeChannelDelivery(state.inbox, state.request)).toBe(
      false
    );
    expect(
      state.inbox.listAttemptEvidence({ attemptId: state.attempt.id }).unwrap()
    ).toMatchObject({
      deliveryNotification: {
        kind: 'actual_dispatch',
        recordedAt: '2026-10-26T23:00:00.000Z',
        scope: CLAUDE_DELIVERY_ATTEMPT_SCOPE,
      },
    });
    const database = state.identity.databaseConnection();
    expect(() =>
      database.run(
        "UPDATE inbox_delivery_claims SET recorded_at = 'later' WHERE attempt_id = ?",
        [state.attempt.id]
      )
    ).toThrow('delivery claims are immutable');
    expect(() =>
      database.run('DELETE FROM inbox_delivery_claims WHERE attempt_id = ?', [
        state.attempt.id,
      ])
    ).toThrow('delivery claims are immutable');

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
    expect(authorizeClaudeChannelDelivery(state.inbox, state.request)).toBe(
      true
    );
    state.inbox
      .recordAcceptedPending({
        attemptId: state.attempt.id,
        receiptId: 'claude-channel:attempt-1',
      })
      .unwrap();

    expect(authorizeClaudeChannelDelivery(state.inbox, state.request)).toBe(
      false
    );
    expect(
      state.inbox.listAttemptEvidence({ attemptId: state.attempt.id }).unwrap()
        .deliveryNotification
    ).not.toBeNull();
  });

  test('retains the durable claim when native notification becomes unknown', async () => {
    const state = fixture();
    state.inbox.beginSubmission(state.attempt.id).unwrap();
    const socketPath = temporaryPath('channel.sock');
    let notifications = 0;
    const started = startClaudeChannelBridge({
      authorizeDelivery: (delivery) =>
        authorizeClaudeChannelDelivery(state.inbox, delivery),
      isReady: () => true,
      nativeSessionId: state.request.nativeSessionId,
      notify: () => {
        notifications += 1;
        return Promise.reject(new Error('outcome unavailable'));
      },
      ownerGeneration: state.request.ownerGeneration,
      ownerId: state.request.ownerId,
      socketPath,
    }).unwrap();
    bridges.push(started);

    const first = await submitClaudeChannel({ ...state.request, socketPath });
    const replay = await submitClaudeChannel({ ...state.request, socketPath });
    expect(first.isErr() && first.error.kind).toBe('unknown');
    expect(replay.isErr() && replay.error.kind).toBe('rejected');
    expect(notifications).toBe(1);
    expect(
      state.inbox.listAttemptEvidence({ attemptId: state.attempt.id }).unwrap()
        .deliveryNotification
    ).toMatchObject({ kind: 'actual_dispatch' });
  });

  test('holds a pre-migration submitting Claude attempt as legacy unresolved', async () => {
    const databasePath = temporaryPath('dispatch.sqlite');
    const state = fixture(databasePath);
    state.inbox.beginSubmission(state.attempt.id).unwrap();
    const database = state.identity.databaseConnection();
    database.run('DROP TRIGGER inbox_delivery_claims_no_update');
    database.run('DROP TRIGGER inbox_delivery_claims_no_delete');
    database.run('DROP TABLE inbox_delivery_claims');
    database.run('DELETE FROM schema_migrations WHERE version = 6');
    stores.splice(stores.indexOf(state.identity), 1);
    state.identity.close();

    const reopenedIdentity = openIdentityStore(databasePath).unwrap();
    stores.push(reopenedIdentity);
    const reopenedInbox = createInboxStore(reopenedIdentity).unwrap();
    expect(authorizeClaudeChannelDelivery(reopenedInbox, state.request)).toBe(
      false
    );
    expect(reopenedInbox.getAttempt(state.attempt.id).unwrap().status).toBe(
      'submitting'
    );
    expect(
      reopenedInbox
        .listAttemptEvidence({ attemptId: state.attempt.id })
        .unwrap().deliveryNotification
    ).toMatchObject({
      kind: 'legacy_unresolved',
      scope: CLAUDE_DELIVERY_ATTEMPT_SCOPE,
    });
    expect(
      reopenedIdentity
        .databaseConnection()
        .query<{ version: number }, [number]>(
          'SELECT version FROM schema_migrations WHERE version = ?'
        )
        .get(6)
    ).toEqual({ version: 6 });

    const socketPath = temporaryPath('legacy-channel.sock');
    let notifications = 0;
    const started = startClaudeChannelBridge({
      authorizeDelivery: (delivery) =>
        authorizeClaudeChannelDelivery(reopenedInbox, delivery),
      isReady: () => true,
      nativeSessionId: state.request.nativeSessionId,
      notify: () => {
        notifications += 1;
        return Promise.resolve();
      },
      ownerGeneration: state.request.ownerGeneration,
      ownerId: state.request.ownerId,
      socketPath,
    }).unwrap();
    bridges.push(started);
    const replay = await submitClaudeChannel({ ...state.request, socketPath });
    expect(replay.isErr() && replay.error.kind).toBe('rejected');
    expect(notifications).toBe(0);
  });
});
