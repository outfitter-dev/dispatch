import { createActorMcpBoundary } from '../src/mcp-actor.js';
import type { InboxServices } from '../src/services/inbox.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
} from '../src/store/identity/types.js';

const identities = (): IdentityStoreDependencies => {
  const ids: Record<IdentityIdKind, string[]> = {
    ho: ['ho_00000000000000000000000001'],
    rs: [
      'rs_00000000000000000000000001',
      'rs_00000000000000000000000002',
      'rs_00000000000000000000000003',
    ],
  };
  return {
    clock: () => '2026-10-26T22:00:00.000Z',
    idGenerator: (kind) => {
      const id = ids[kind].shift();
      if (id === undefined) {
        throw new Error(`No ${kind} ID remains`);
      }
      return id;
    },
  };
};

export const setupMessaging = (
  path = ':memory:'
): {
  readonly recipientId: string;
  readonly senderId: string;
  readonly services: InboxServices;
  readonly hostId: string;
} => {
  const identityStore = openIdentityStore(path, identities()).unwrap();
  const host = identityStore.ensureHost({ name: 'Studio' }).unwrap();
  const sender = identityStore
    .registerConversation({
      alias: 'sender',
      hostId: host.id,
      nativeConversationId: 'native-sender',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  const recipient = identityStore
    .registerConversation({
      alias: 'recipient',
      hostId: host.id,
      nativeConversationId: 'native-recipient',
      profileKey: 'default',
      provider: 'claude',
    })
    .unwrap().conversation;
  for (const actor of [
    { conversation: sender, nativeConversationId: 'native-sender' },
    { conversation: recipient, nativeConversationId: 'native-recipient' },
  ]) {
    identityStore
      .bindRuntime({
        authority: 'manage',
        conversationId: actor.conversation.id,
        expectedGeneration: 0,
        hostId: host.id,
        nativeConversationId: actor.nativeConversationId,
        profileKey: 'default',
        provider: actor.conversation.provider,
      })
      .unwrap();
  }
  const messageIds = ['message-1', 'message-2'];
  const inboxStore = createInboxStore(identityStore, {
    attemptIdGenerator: () => 'attempt-1',
    clock: () => '2026-10-26T22:01:00.000Z',
    messageIdGenerator: () => {
      const id = messageIds.shift();
      if (id === undefined) {
        throw new Error('No message ID remains');
      }
      return id;
    },
  }).unwrap();
  return {
    hostId: host.id,
    recipientId: recipient.id,
    senderId: sender.id,
    services: { identityStore, inboxStore },
  };
};

export const actorBoundaryFor = (
  actorId: string,
  nativeConversationId: string,
  provider: 'claude' | 'codex'
) =>
  createActorMcpBoundary({
    DISPATCH_NEXT_ACTOR_GENERATION: '1',
    DISPATCH_NEXT_ACTOR_ID: actorId,
    DISPATCH_NEXT_ACTOR_NATIVE_ID: nativeConversationId,
    DISPATCH_NEXT_ACTOR_PROVIDER: provider,
  }).unwrap();
