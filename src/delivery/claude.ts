import * as Trails from '@ontrails/core';
import { isAbsolute } from 'node:path';

import { submitClaudeChannel } from '../providers/claude-channel-client.js';
import type {
  ClaudeChannelSubmitInput,
  ClaudeChannelSubmissionError,
} from '../providers/claude-channel-client.js';
import type { ClaudeChannelAccepted } from '../providers/claude-channel-protocol.js';
import { claudeNativeSessionIdSchema } from '../providers/claude-channel-protocol.js';
import type { InboxStore, InboxStoreError } from '../store/inbox/store.js';
import type {
  AddressedMessage,
  DeliveryAttempt,
} from '../store/inbox/types.js';

export const CLAUDE_DELIVERY_ATTEMPT_SCOPE = 'claude-native-channel';
export const CLAUDE_DELIVERY_PROFILE = 'default';

type ClaudeDeliveryInbox = Pick<
  InboxStore,
  | 'beginSubmission'
  | 'getAttempt'
  | 'getMessage'
  | 'listAttempts'
  | 'recordAcceptedPending'
  | 'recordRejected'
  | 'recordUnknown'
  | 'reserveAttempt'
>;

export type ClaudeChannelSubmit = (
  input: ClaudeChannelSubmitInput
) => Promise<
  Trails.Result<ClaudeChannelAccepted, ClaudeChannelSubmissionError>
>;

export type DeliverClaudeMessageInput = Readonly<{
  idempotencyKey: string;
  inbox: ClaudeDeliveryInbox;
  localStationId: string;
  messageId: string;
  socketPath: string;
  submit?: ClaudeChannelSubmit;
}>;

const unsupported = (reason: string): Trails.Result<never, InboxStoreError> =>
  Trails.Result.err(new Trails.ValidationError(reason));

const preflight = (
  message: AddressedMessage,
  localStationId: string
): Trails.Result<void, InboxStoreError> => {
  if (message.stationId !== localStationId) {
    return unsupported('Claude delivery requires the configured local station');
  }
  if (message.activation !== 'request_delivery') {
    return unsupported('Message did not request delivery');
  }
  if (message.recipientProvider !== 'claude') {
    return unsupported('Claude delivery requires a Claude recipient');
  }
  if (message.recipientProfileKey !== CLAUDE_DELIVERY_PROFILE) {
    return unsupported('Claude delivery requires the default profile');
  }
  if (
    !claudeNativeSessionIdSchema.safeParse(
      message.recipientNativeConversationId
    ).success
  ) {
    return unsupported('Claude delivery requires a native UUID target');
  }
  if (
    message.recipientAuthority !== 'manage' ||
    message.recipientBindingGeneration === null
  ) {
    return unsupported('Claude delivery requires a managed frozen target');
  }
  return Trails.Result.ok();
};

export const formatClaudeDeliveryContent = (
  message: AddressedMessage
): string =>
  [
    `Dispatch message ${message.id}`,
    '',
    message.body,
    '',
    'Use the Dispatch MCP inbox tools to record read or acknowledgement and to reply.',
    'Receiving this channel event does not acknowledge this message.',
  ].join('\n');

const findAttempt = (
  attempts: readonly DeliveryAttempt[],
  idempotencyKey: string
): DeliveryAttempt | undefined =>
  attempts.find(
    (attempt) =>
      attempt.attemptScope === CLAUDE_DELIVERY_ATTEMPT_SCOPE &&
      attempt.idempotencyKey === idempotencyKey
  );

const existingAttempt = (
  inbox: ClaudeDeliveryInbox,
  messageId: string,
  idempotencyKey: string
): Trails.Result<DeliveryAttempt | undefined, InboxStoreError> => {
  const listed = inbox.listAttempts(messageId);
  if (listed.isErr()) {
    return listed;
  }
  return Trails.Result.ok(findAttempt(listed.value, idempotencyKey));
};

const beginOnce = (
  inbox: ClaudeDeliveryInbox,
  attempt: DeliveryAttempt
): Trails.Result<
  Readonly<{ attempt: DeliveryAttempt; claimed: boolean }>,
  InboxStoreError
> => {
  if (attempt.status !== 'reserved') {
    return Trails.Result.ok({ attempt, claimed: false });
  }
  const begun = inbox.beginSubmission(attempt.id);
  if (begun.isOk()) {
    return Trails.Result.ok({ attempt: begun.value, claimed: true });
  }
  const current = inbox.getAttempt(attempt.id);
  return current.isOk() && current.value.status !== 'reserved'
    ? Trails.Result.ok({ attempt: current.value, claimed: false })
    : begun;
};

const finishSubmission = (
  inbox: ClaudeDeliveryInbox,
  attemptId: string,
  outcome: Trails.Result<ClaudeChannelAccepted, ClaudeChannelSubmissionError>
): Trails.Result<DeliveryAttempt, InboxStoreError> => {
  if (outcome.isOk()) {
    return inbox.recordAcceptedPending({
      attemptId,
      receiptId: `claude-channel:${outcome.value.deliveryId}`,
    });
  }
  if (outcome.error.kind === 'unknown') {
    return inbox.recordUnknown({
      attemptId,
      reason: 'provider_result_unavailable',
    });
  }
  return inbox.recordRejected({
    attemptId,
    provenance: {
      kind:
        outcome.error.kind === 'unavailable'
          ? 'native_tool'
          : 'provider_evidence',
      reference: `claude-channel:${
        outcome.error.kind === 'rejected'
          ? outcome.error.reason
          : outcome.error.kind
      }`,
    },
  });
};

export const deliverClaudeMessage = async (
  input: DeliverClaudeMessageInput
): Promise<Trails.Result<DeliveryAttempt, InboxStoreError>> => {
  const message = input.inbox.getMessage(input.messageId);
  if (message.isErr()) {
    return message;
  }
  const supported = preflight(message.value, input.localStationId);
  if (supported.isErr()) {
    return supported;
  }
  const existing = existingAttempt(
    input.inbox,
    message.value.id,
    input.idempotencyKey
  );
  if (existing.isErr()) {
    return existing;
  }
  if (existing.value !== undefined && existing.value.status !== 'reserved') {
    return Trails.Result.ok(existing.value);
  }
  if (!isAbsolute(input.socketPath)) {
    return unsupported('Claude delivery requires an absolute channel socket');
  }
  const prepared =
    existing.value === undefined
      ? input.inbox.reserveAttempt({
          idempotencyKey: input.idempotencyKey,
          messageId: message.value.id,
          scope: CLAUDE_DELIVERY_ATTEMPT_SCOPE,
        })
      : Trails.Result.ok(existing.value);
  if (prepared.isErr()) {
    return prepared;
  }
  const begun = beginOnce(input.inbox, prepared.value);
  if (begun.isErr()) {
    return begun;
  }
  if (!begun.value.claimed) {
    return Trails.Result.ok(begun.value.attempt);
  }

  const submit = input.submit ?? submitClaudeChannel;
  try {
    const outcome = await submit({
      content: formatClaudeDeliveryContent(message.value),
      deliveryId: begun.value.attempt.id,
      nativeSessionId: begun.value.attempt.targetNativeConversationId,
      ownerGeneration: begun.value.attempt.bindingGeneration,
      ownerId: begun.value.attempt.targetActorId,
      socketPath: input.socketPath,
    });
    return finishSubmission(input.inbox, begun.value.attempt.id, outcome);
  } catch {
    return input.inbox.recordUnknown({
      attemptId: begun.value.attempt.id,
      reason: 'provider_result_unavailable',
    });
  }
};
