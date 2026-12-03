import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { ConflictError, Result } from '@ontrails/core';
import type { Result as TrailsResult } from '@ontrails/core';

import {
  isCodexQueueThreadId,
  submitCodexQueue,
} from '../providers/codex-queue.js';
import type {
  CodexQueueError,
  CodexQueueInput,
  CodexQueueOutcome,
} from '../providers/codex-queue.js';
import type { InboxStore, InboxStoreError } from '../store/inbox/store.js';
import type {
  AddressedMessage,
  DeliveryAttempt,
} from '../store/inbox/types.js';

export const CODEX_ATTEMPT_SCOPE = 'codex-native-queue';

export type CodexDeliveryLedger = Pick<
  InboxStore,
  | 'beginSubmission'
  | 'getMessage'
  | 'listAttempts'
  | 'recordAcceptedPending'
  | 'recordRejected'
  | 'recordUnknown'
  | 'reserveAttempt'
>;

export type CodexQueueSubmitter = (
  input: CodexQueueInput
) => Promise<TrailsResult<CodexQueueOutcome, CodexQueueError>>;

export type DeliverCodexMessageInput = Readonly<{
  codexPath?: string;
  idempotencyKey: string;
  inbox: CodexDeliveryLedger;
  localStationId: string;
  messageId: string;
  submit?: CodexQueueSubmitter;
}>;

const unsupported = (message: string): TrailsResult<never, ConflictError> =>
  Result.err(new ConflictError(message));

const validateMessage = (
  message: AddressedMessage,
  localStationId: string
): TrailsResult<void, ConflictError> => {
  if (message.activation !== 'request_delivery') {
    return unsupported('Message did not request delivery');
  }
  if (message.stationId !== localStationId) {
    return unsupported('Codex delivery supports only the local station');
  }
  if (message.recipientProvider !== 'codex') {
    return unsupported('Message recipient is not a Codex conversation');
  }
  if (message.recipientProfileKey !== 'default') {
    return unsupported('Codex delivery supports only the default profile');
  }
  if (!isCodexQueueThreadId(message.recipientNativeConversationId)) {
    return unsupported('Codex native conversation is not queue-addressable');
  }
  // Inbox bodies are already bounded to 64 KiB UTF-8. The native queue wrapper
  // supports that size, but its argv transport cannot represent a NUL byte.
  if (message.body.includes('\0')) {
    return unsupported('Codex queue messages cannot contain a null byte');
  }
  return Result.ok();
};

const executablePath = (configuredPath: string): string | null => {
  const resolved = isAbsolute(configuredPath)
    ? configuredPath
    : Bun.which(configuredPath);
  if (resolved === null) {
    return null;
  }
  try {
    accessSync(resolved, constants.X_OK);
    return statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
};

const priorAttempt = (
  attempts: readonly DeliveryAttempt[],
  idempotencyKey: string
): DeliveryAttempt | null =>
  attempts.find(
    (attempt) =>
      attempt.attemptScope === CODEX_ATTEMPT_SCOPE &&
      attempt.idempotencyKey === idempotencyKey
  ) ?? null;

const payload = (
  message: AddressedMessage
): string => `Dispatch Next message ID: ${message.id}

This durable message is addressed to this bound Codex conversation.
After reading it, use the Dispatch Next MCP tools to record that you read and acknowledge it, or send a reply. Queue acceptance alone is not an acknowledgment.

Message body:
${message.body}`;

const recordTransportError = (
  inbox: CodexDeliveryLedger,
  attemptId: string,
  error: CodexQueueError
): TrailsResult<DeliveryAttempt, InboxStoreError> =>
  inbox.recordRejected({
    attemptId,
    provenance: {
      kind: 'native_tool',
      reference: `codex_queue_${error.kind}:${error.reason}`,
    },
  });

const currentAfterBeginConflict = (
  inbox: CodexDeliveryLedger,
  messageId: string,
  idempotencyKey: string
): TrailsResult<DeliveryAttempt | null, InboxStoreError> => {
  const attempts = inbox.listAttempts(messageId);
  return attempts.isErr()
    ? attempts
    : Result.ok(priorAttempt(attempts.value, idempotencyKey));
};

export const deliverCodexMessage = async (
  input: DeliverCodexMessageInput
): Promise<TrailsResult<DeliveryAttempt, InboxStoreError>> => {
  const message = input.inbox.getMessage(input.messageId);
  if (message.isErr()) {
    return message;
  }
  const supported = validateMessage(message.value, input.localStationId);
  if (supported.isErr()) {
    return supported;
  }

  const attempts = input.inbox.listAttempts(message.value.id);
  if (attempts.isErr()) {
    return attempts;
  }
  const existing = priorAttempt(attempts.value, input.idempotencyKey);
  if (existing !== null && existing.status !== 'reserved') {
    return Result.ok(existing);
  }

  const codexPath = executablePath(input.codexPath ?? 'codex');
  if (codexPath === null) {
    return unsupported('Codex queue executable is unavailable');
  }

  const reserved = input.inbox.reserveAttempt({
    idempotencyKey: input.idempotencyKey,
    messageId: message.value.id,
    scope: CODEX_ATTEMPT_SCOPE,
  });
  if (reserved.isErr()) {
    return reserved;
  }
  const begun = input.inbox.beginSubmission(reserved.value.id);
  if (begun.isErr()) {
    const current = currentAfterBeginConflict(
      input.inbox,
      message.value.id,
      input.idempotencyKey
    );
    if (current.isErr()) {
      return current;
    }
    return current.value !== null && current.value.status !== 'reserved'
      ? Result.ok(current.value)
      : begun;
  }

  let submitted: TrailsResult<CodexQueueOutcome, CodexQueueError>;
  try {
    submitted = await (input.submit ?? submitCodexQueue)({
      codexPath,
      message: payload(message.value),
      threadId: begun.value.targetNativeConversationId,
    });
  } catch {
    return input.inbox.recordUnknown({
      attemptId: begun.value.id,
      reason: 'provider_result_unavailable',
    });
  }

  if (submitted.isErr()) {
    return recordTransportError(input.inbox, begun.value.id, submitted.error);
  }
  if (
    submitted.value.status === 'accepted_pending' &&
    submitted.value.threadId.toLowerCase() ===
      begun.value.targetNativeConversationId.toLowerCase()
  ) {
    return input.inbox.recordAcceptedPending({
      attemptId: begun.value.id,
      receiptId: submitted.value.queueId,
    });
  }
  return input.inbox.recordUnknown({
    attemptId: begun.value.id,
    reason: 'provider_result_unavailable',
  });
};
