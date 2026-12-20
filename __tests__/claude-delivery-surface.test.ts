import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { executeTrail } from '@ontrails/core';

import { attemptSchema } from '../src/messaging/schemas.js';
import { startClaudeChannelBridge } from '../src/providers/claude-channel.js';
import { identityStoreResource } from '../src/services/identity.js';
import { createInboxServices } from '../src/services/inbox.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { messageDeliver } from '../src/trails/message-deliver.js';
import type { ClaudeChannelBridge } from '../src/providers/claude-channel.js';
import type { ClaudeChannelMetadata } from '../src/providers/claude-channel-protocol.js';
import { operatorPermit } from './operator-permit-fixture.js';

const NATIVE_ID = '01a17a2d-2548-76f1-911b-2e25786bd7bf';
const bridges: ClaudeChannelBridge[] = [];
const directories: string[] = [];

const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-claude-delivery-'));
  directories.push(directory);
  chmodSync(directory, 0o700);
  const identity = openIdentityStore(
    join(directory, 'dispatch.sqlite')
  ).unwrap();
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const sender = identity
    .registerConversation({
      hostId: host.id,
      nativeConversationId: 'sender-native',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  const recipient = identity
    .registerConversation({
      hostId: host.id,
      nativeConversationId: NATIVE_ID,
      profileKey: 'default',
      provider: 'claude',
    })
    .unwrap().conversation;
  identity
    .bindRuntime({
      authority: 'manage',
      conversationId: recipient.id,
      expectedGeneration: 0,
      hostId: host.id,
      nativeConversationId: NATIVE_ID,
      profileKey: 'default',
      provider: 'claude',
    })
    .unwrap();
  const services = createInboxServices(identity).unwrap();
  const message = services.inboxStore
    .send({
      activation: 'request_delivery',
      body: 'Review the Claude channel delivery.',
      hostId: host.id,
      idempotencyKey: 'message-intent',
      recipientReference: recipient.id,
      senderActorId: sender.id,
    })
    .unwrap();
  return {
    directory,
    host,
    identity,
    message,
    recipient,
    resources: { [identityStoreResource.id]: identity },
    sender,
    services,
  };
};

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    await bridge.stop();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('Claude message.deliver surface', () => {
  test('routes from the frozen provider and returns duplicate state without configuration', async () => {
    const context = fixture();
    const notifications: {
      content: string;
      metadata: ClaudeChannelMetadata;
    }[] = [];
    const socketPath = join(context.directory, 'channel.sock');
    const started = startClaudeChannelBridge({
      authorizeDelivery: () => true,
      isReady: () => true,
      nativeSessionId: NATIVE_ID,
      notify: (content, metadata) => {
        notifications.push({ content, metadata });
        return Promise.resolve();
      },
      ownerGeneration: 1,
      ownerId: context.recipient.id,
      socketPath,
    });
    expect(started.isOk()).toBe(true);
    if (started.isErr()) {
      return;
    }
    bridges.push(started.value);
    const input = {
      actorId: context.sender.id,
      idempotencyKey: 'claude-delivery',
      localHostId: context.host.id,
      messageId: context.message.id,
      operatorReference: 'test:claude-delivery',
    };

    const delivered = await executeTrail(messageDeliver, input, {
      ctx: {
        env: { DISPATCH_CLAUDE_CHANNEL_SOCKET: socketPath },
        permit: operatorPermit,
      },
      resources: context.resources,
    });
    const duplicate = await executeTrail(messageDeliver, input, {
      ctx: { env: {}, permit: operatorPermit },
      resources: context.resources,
    });

    const accepted = attemptSchema.parse(delivered.unwrap());
    expect(accepted).toMatchObject({
      provider: 'claude',
      status: 'accepted_pending',
      targetNativeConversationId: NATIVE_ID,
    });
    expect(accepted.acceptedReceiptId).toBe(`claude-channel:${accepted.id}`);
    expect(duplicate.unwrap()).toEqual(accepted);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.content).toContain(context.message.body);
    expect(notifications[0]?.metadata).toMatchObject({
      nativeSessionId: NATIVE_ID,
      ownerGeneration: 1,
      ownerId: context.recipient.id,
    });
    expect(
      context.services.inboxStore.listFacts(context.message.id).unwrap()
    ).toEqual([]);
    context.identity.close();
  });

  test('rejects missing and relative socket configuration before reservation', async () => {
    for (const environment of [
      {},
      { DISPATCH_CLAUDE_CHANNEL_SOCKET: '' },
      { DISPATCH_CLAUDE_CHANNEL_SOCKET: 'relative/channel.sock' },
    ]) {
      const context = fixture();
      const result = await executeTrail(
        messageDeliver,
        {
          actorId: context.sender.id,
          idempotencyKey: 'invalid-config',
          localHostId: context.host.id,
          messageId: context.message.id,
          operatorReference: 'test:invalid-config',
        },
        {
          ctx: { env: environment, permit: operatorPermit },
          resources: context.resources,
        }
      );

      expect(result.isErr()).toBe(true);
      expect(
        context.services.inboxStore.listAttempts(context.message.id).unwrap()
      ).toEqual([]);
      context.identity.close();
    }
  });
});
