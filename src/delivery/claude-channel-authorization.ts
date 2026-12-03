import {
  CLAUDE_DELIVERY_ATTEMPT_SCOPE,
  CLAUDE_DELIVERY_PROFILE,
  formatClaudeDeliveryContent,
} from './claude.js';
import type { ClaudeChannelDeliveryRequest } from '../providers/claude-channel-protocol.js';
import type { InboxStore } from '../store/inbox/store.js';

type ClaudeChannelAuthorizationStore = Pick<
  InboxStore,
  'claimDeliveryNotification'
>;

export const authorizeClaudeChannelDelivery = (
  inbox: ClaudeChannelAuthorizationStore,
  delivery: ClaudeChannelDeliveryRequest
): boolean =>
  inbox
    .claimDeliveryNotification({
      attemptId: delivery.deliveryId,
      attemptScope: CLAUDE_DELIVERY_ATTEMPT_SCOPE,
      bindingGeneration: delivery.ownerGeneration,
      matchesMessage: (message) =>
        message.activation === 'request_delivery' &&
        message.recipientProvider === 'claude' &&
        message.recipientProfileKey === CLAUDE_DELIVERY_PROFILE &&
        message.recipientActorId === delivery.ownerId &&
        message.recipientNativeConversationId === delivery.nativeSessionId &&
        message.recipientBindingGeneration === delivery.ownerGeneration &&
        formatClaudeDeliveryContent(message) === delivery.content,
      profileKey: CLAUDE_DELIVERY_PROFILE,
      provider: 'claude',
      targetActorId: delivery.ownerId,
      targetNativeConversationId: delivery.nativeSessionId,
    })
    .isOk();
