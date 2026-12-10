import { ConflictError, Result } from '@ontrails/core';
import type { TrailsError, ValidationError } from '@ontrails/core';
import {
  canonicalClaudeProjectSession,
  submitClaudeProject,
} from '../providers/claude-project.js';
import type {
  ClaudeProjectSubmission,
  ClaudeProjectSubmitInput,
} from '../providers/claude-project.js';
import { internalError } from '../store/identity/errors.js';
import { transactionResult } from '../store/identity/transaction.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { InboxStore } from '../store/inbox/store.js';
import type {
  AddressedMessage,
  DeliveryAttempt,
} from '../store/inbox/types.js';
import {
  CLAUDE_PROJECT_PROFILE,
  getClaudeProjectTarget,
  holdClaudeProjectTarget,
} from './claude-project-targets.js';
import type { ClaudeProjectTarget } from './claude-project-targets.js';

export const CLAUDE_PROJECT_ATTEMPT_SCOPE = 'claude-project-native';
export type ClaudeProjectSubmit = (
  input: ClaudeProjectSubmitInput
) => Promise<Result<ClaudeProjectSubmission, ValidationError>>;
/** Implemented by the host's independently verified project-directory integration. */
export type CoordinatorResolver = (
  target: ClaudeProjectTarget
) => Promise<string | null>;
export type DeliverClaudeProjectInput = Readonly<{
  identity: IdentityStore;
  inbox: InboxStore;
  localHostId: string;
  messageId: string;
  idempotencyKey: string;
  claudePath: string;
  submit?: ClaudeProjectSubmit;
  resolveCoordinator?: CoordinatorResolver;
}>;

const validateMessage = (
  message: AddressedMessage,
  localHostId: string
): Result<void, TrailsError> => {
  if (
    message.hostId !== localHostId ||
    message.recipientProvider !== 'claude' ||
    message.recipientProfileKey !== CLAUDE_PROJECT_PROFILE ||
    message.activation !== 'request_delivery'
  ) {
    return Result.err(
      new ConflictError(
        'Message does not target an enrolled Claude project route on this host'
      )
    );
  }
  return Result.ok();
};
const validateTarget = (
  target: ClaudeProjectTarget,
  message: AddressedMessage,
  localHostId: string
): Result<void, TrailsError> => {
  if (
    target.state !== 'active' ||
    target.bindingGeneration !== message.recipientBindingGeneration ||
    target.nativeSessionId !== message.recipientNativeConversationId ||
    target.hostId !== localHostId
  ) {
    return Result.err(
      new ConflictError(
        'Claude project route requires explicit relinking or a newly addressed message'
      )
    );
  }
  return Result.ok();
};
const verifyCoordinator = async (
  input: DeliverClaudeProjectInput,
  target: ClaudeProjectTarget
): Promise<Result<void, TrailsError>> => {
  if (target.role === 'coordinator') {
    let current: string | null = null;
    try {
      current = (await input.resolveCoordinator?.(target)) ?? null;
    } catch {
      /* An unavailable directory cannot prove the coordinator route. */
    }
    if (
      current === null ||
      canonicalClaudeProjectSession(current) !== target.nativeSessionId
    ) {
      const held = holdClaudeProjectTarget(input.identity, target);
      if (held.isErr()) {
        return held;
      }
      return Result.err(
        new ConflictError(
          'Coordinator route changed or cannot be verified; relink required'
        )
      );
    }
  }
  return Result.ok();
};

const submitAttempt = async (
  input: DeliverClaudeProjectInput,
  attempt: DeliveryAttempt,
  body: string
): Promise<Result<DeliveryAttempt, TrailsError>> => {
  try {
    const outcome = await (input.submit ?? submitClaudeProject)({
      claudePath: input.claudePath,
      message: body,
      nativeSessionId: attempt.targetNativeConversationId,
    });
    if (outcome.isErr()) {
      return input.inbox.recordRejected({
        attemptId: attempt.id,
        provenance: {
          kind: 'native_tool',
          reference: 'claude-project:preflight-rejected',
        },
      });
    }
    return outcome.value.status === 'accepted_pending' &&
      canonicalClaudeProjectSession(outcome.value.nativeSessionId) ===
        attempt.targetNativeConversationId
      ? input.inbox.recordAcceptedPending({
          attemptId: attempt.id,
          receiptId: `claude-project:${attempt.id}`,
        })
      : input.inbox.recordUnknown({
          attemptId: attempt.id,
          reason: 'provider_result_unavailable',
        });
  } catch {
    return input.inbox.recordUnknown({
      attemptId: attempt.id,
      reason: 'provider_result_unavailable',
    });
  }
};

type SubmissionClaim = Readonly<{ attempt: DeliveryAttempt; claimed: boolean }>;

/** A committed hold and a submission claim share one SQLite write fence. */
const claimAttempt = (
  input: DeliverClaudeProjectInput,
  message: AddressedMessage,
  existing: DeliveryAttempt | undefined
): Result<SubmissionClaim, TrailsError> => {
  try {
    return transactionResult<SubmissionClaim, TrailsError>(
      input.identity.databaseConnection(),
      () => {
        const reserved =
          existing === undefined
            ? input.inbox.reserveAttempt({
                idempotencyKey: input.idempotencyKey,
                messageId: message.id,
                scope: CLAUDE_PROJECT_ATTEMPT_SCOPE,
              })
            : input.inbox.getAttempt(existing.id);
        if (reserved.isErr()) {
          return reserved;
        }
        if (reserved.value.status !== 'reserved') {
          return Result.ok({ attempt: reserved.value, claimed: false });
        }
        const target = getClaudeProjectTarget(
          input.identity,
          message.recipientActorId
        );
        if (target.isErr()) {
          return target;
        }
        const valid = validateTarget(target.value, message, input.localHostId);
        if (valid.isErr()) {
          return valid;
        }
        const begun = input.inbox.beginSubmission(reserved.value.id);
        if (begun.isErr()) {
          return begun;
        }
        return Result.ok({ attempt: begun.value, claimed: true });
      }
    );
  } catch (error) {
    return Result.err(
      internalError('Could not claim Claude project submission', error)
    );
  }
};

export const deliverClaudeProjectMessage = async (
  input: DeliverClaudeProjectInput
): Promise<Result<DeliveryAttempt, TrailsError>> => {
  const message = input.inbox.getMessage(input.messageId);
  if (message.isErr()) {
    return message;
  }
  const addressedMessage = message.value;
  const supported = validateMessage(addressedMessage, input.localHostId);
  if (supported.isErr()) {
    return supported;
  }
  const attempts = input.inbox.listAttempts(addressedMessage.id);
  if (attempts.isErr()) {
    return attempts;
  }
  const existing = attempts.value.find(
    (attempt) =>
      attempt.attemptScope === CLAUDE_PROJECT_ATTEMPT_SCOPE &&
      attempt.idempotencyKey === input.idempotencyKey
  );
  if (existing !== undefined && existing.status !== 'reserved') {
    return Result.ok(existing);
  }
  const target = getClaudeProjectTarget(
    input.identity,
    addressedMessage.recipientActorId
  );
  if (target.isErr()) {
    return target;
  }
  const enrolledTarget = target.value;
  const valid = validateTarget(
    enrolledTarget,
    addressedMessage,
    input.localHostId
  );
  if (valid.isErr()) {
    return valid;
  }
  const resolved = await verifyCoordinator(input, enrolledTarget);
  if (resolved.isErr()) {
    return resolved;
  }
  const claim = claimAttempt(input, addressedMessage, existing);
  if (claim.isErr()) {
    return claim;
  }
  if (!claim.value.claimed) {
    return Result.ok(claim.value.attempt);
  }
  return submitAttempt(input, claim.value.attempt, addressedMessage.body);
};
