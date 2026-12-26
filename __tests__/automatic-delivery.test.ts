import { describe, expect, test } from 'bun:test';

import { createCliHarness } from '@ontrails/testing/cli';

import { automaticDeliveryOf } from '../src/daemon/automatic-delivery.js';
import { pendingDeliveryByIdSql } from '../src/daemon/pending-delivery.js';
import {
  migrateWorkerOwnership,
  recordWorkerOwnership,
} from '../src/runtime/worker-ownership.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import type { MessageActivation } from '../src/store/inbox/types.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { operatorMessagingApp } from '../src/trails/operator-messaging.js';
import { operatorPermit } from './operator-permit-fixture.js';

const setup = () => {
  const identity = openIdentityStore(':memory:').unwrap();
  const inbox = createInboxStore(identity).unwrap();
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const register = (alias: string, nativeConversationId: string) =>
    identity
      .registerConversation({
        alias,
        hostId: host.id,
        nativeConversationId,
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap().conversation.id;
  const sender = register('sender', '018f1f04-95d1-7b31-b90f-fdfb913ad900');
  const native = '018f1f04-95d1-7b31-b90f-fdfb913ad901';
  const recipient = register('recipient', native);
  let sent = 0;
  return {
    bind: () =>
      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: recipient,
          expectedGeneration: 0,
          hostId: host.id,
          nativeConversationId: native,
          profileKey: 'default',
          provider: 'codex',
        })
        .unwrap(),
    host,
    identity,
    inbox,
    own: () => {
      migrateWorkerOwnership(identity.databaseConnection());
      recordWorkerOwnership(identity, {
        childConversationId: recipient,
        hostId: host.id,
        outliveParent: false,
        parentConversationId: sender,
      }).unwrap();
    },
    recipient,
    send: (activation: MessageActivation = 'request_delivery') => {
      sent += 1;
      return inbox
        .send({
          activation,
          body: 'hello',
          hostId: host.id,
          idempotencyKey: `send-${sent}`,
          recipientReference: recipient,
          senderActorId: sender,
        })
        .unwrap();
    },
    sender,
  };
};

const nobody: ReadonlySet<string> = new Set();

describe('what a sender is told about automatic delivery', () => {
  test('names why a message waits, and when it does not', () => {
    const s = setup();
    try {
      const database = s.identity.databaseConnection();
      const beforeBinding = s.send();
      expect(automaticDeliveryOf(database, nobody, beforeBinding)).toBe(
        'recipient_not_reachable'
      );
      s.bind();
      expect(automaticDeliveryOf(database, nobody, beforeBinding)).toBe(
        'recipient_not_reachable'
      );
      expect(automaticDeliveryOf(database, nobody, s.send('inbox_only'))).toBe(
        'not_requested'
      );
      const message = s.send();
      expect(automaticDeliveryOf(database, nobody, message)).toBe(
        'sender_not_approved'
      );
      expect(automaticDeliveryOf(database, new Set([s.sender]), message)).toBe(
        'expected'
      );
      s.own();
      expect(automaticDeliveryOf(database, nobody, message)).toBe('expected');
      s.inbox
        .acknowledge({
          messageId: message.id,
          provenance: { kind: 'operator', reference: 'test' },
          recipientActorId: s.recipient,
        })
        .unwrap();
      expect(automaticDeliveryOf(database, nobody, message)).toBe(
        'already_handled'
      );
    } finally {
      s.identity.close();
    }
  });

  test('does not count a reservation the daemon never submitted as a try', () => {
    const s = setup();
    try {
      s.bind();
      const database = s.identity.databaseConnection();
      const message = s.send();
      s.inbox
        .reserveAttempt({
          idempotencyKey: `daemon-auto:${message.id}`,
          messageId: message.id,
          scope: 'codex-native-queue',
        })
        .unwrap();
      const approved = new Set([s.sender]);
      expect(automaticDeliveryOf(database, approved, message)).toBe('expected');
      s.identity.archiveConversation({ conversationId: s.recipient }).unwrap();
      expect(automaticDeliveryOf(database, approved, message)).toBe(
        'recipient_not_reachable'
      );
    } finally {
      s.identity.close();
    }
  });

  test('agrees with the server about a delivery that was refused before', () => {
    const s = setup();
    try {
      s.bind();
      const database = s.identity.databaseConnection();
      const message = s.send();
      const attempt = s.inbox
        .reserveAttempt({
          idempotencyKey: 'by-hand',
          messageId: message.id,
          scope: 'codex-native-queue',
        })
        .unwrap();
      const approved = new Set([s.sender]);
      expect(automaticDeliveryOf(database, approved, message)).toBe(
        'already_handled'
      );
      s.inbox.beginSubmission(attempt.id).unwrap();
      s.inbox
        .recordRejected({
          attemptId: attempt.id,
          provenance: { kind: 'operator', reference: 'test' },
        })
        .unwrap();
      const candidate = database
        .query(pendingDeliveryByIdSql({ excludeHostedOwned: false }))
        .get(message.hostId, message.id);
      expect(candidate).not.toBeNull();
      expect(automaticDeliveryOf(database, approved, message)).toBe('expected');
    } finally {
      s.identity.close();
    }
  });

  test('is part of what the send command answers', async () => {
    const s = setup();
    try {
      s.bind();
      const send = async (key: string, env: Record<string, string>) => {
        const cli = createCliHarness({
          ctx: { env, permit: operatorPermit },
          graph: operatorMessagingApp,
          resources: { 'store.identity': s.identity },
        });
        const result = await cli.run(
          `message send --actor-id ${s.sender} --operator-reference operator/test --recipient-reference recipient --activation request_delivery --body hello --idempotency-key ${key}`
        );
        expect(result.exitCode).toBe(0);
        return result.json;
      };
      expect(await send('one', {})).toMatchObject({
        automaticDelivery: 'sender_not_approved',
      });
      expect(
        await send('two', { DISPATCH_AUTO_DELIVERY_SENDERS: ` ${s.sender} ` })
      ).toMatchObject({ automaticDelivery: 'expected' });
    } finally {
      s.identity.close();
    }
  });
});
