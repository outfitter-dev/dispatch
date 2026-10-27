import {
  CLAUDE_DELIVERY_ATTEMPT_SCOPE,
  CLAUDE_DELIVERY_PROFILE,
  formatClaudeDeliveryContent,
} from './claude.js';
import type { ClaudeChannelDeliveryRequest } from '../providers/claude-channel-protocol.js';
import type { InboxStore } from '../store/inbox/store.js';

type ClaudeChannelAuthorizationStore = Pick<
  InboxStore,
  'getAttempt' | 'getMessage'
>;

export const authorizeClaudeChannelDelivery = (
  inbox: ClaudeChannelAuthorizationStore,
  delivery: ClaudeChannelDeliveryRequest
): boolean => {
  const attempt = inbox.getAttempt(delivery.deliveryId);
  if (attempt.isErr()) {
    return false;
  }
  const message = inbox.getMessage(attempt.value.messageId);
  if (message.isErr()) {
    return false;
  }
  return (
    attempt.value.status === 'submitting' &&
    attempt.value.attemptScope === CLAUDE_DELIVERY_ATTEMPT_SCOPE &&
    attempt.value.provider === 'claude' &&
    attempt.value.profileKey === CLAUDE_DELIVERY_PROFILE &&
    attempt.value.targetActorId === delivery.ownerId &&
    attempt.value.targetNativeConversationId === delivery.nativeSessionId &&
    attempt.value.bindingGeneration === delivery.ownerGeneration &&
    message.value.activation === 'request_delivery' &&
    message.value.recipientProvider === 'claude' &&
    message.value.recipientProfileKey === CLAUDE_DELIVERY_PROFILE &&
    message.value.recipientActorId === delivery.ownerId &&
    message.value.recipientNativeConversationId === delivery.nativeSessionId &&
    message.value.recipientBindingGeneration === delivery.ownerGeneration &&
    formatClaudeDeliveryContent(message.value) === delivery.content
  );
};
