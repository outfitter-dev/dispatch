import { Result, trail } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';

import {
  allowAttemptRetry,
  listMessageAttempts,
  reconcileAttempt,
  showAttempt,
} from '../messaging/actions.js';
import { operatorPrincipal } from '../messaging/context.js';
import {
  attemptEvidenceSchema,
  attemptSchema,
  messageIdInput,
  operatorActorInput,
  pageLimitInput,
} from '../messaging/schemas.js';
import { identityStoreResource } from '../services/identity.js';
import { inboxServicesFrom } from '../services/inbox.js';
import type {
  AttemptEvidencePage,
  DeliveryAttempt,
} from '../store/inbox/index.js';
import { dispatchScopes } from '../permits.js';

const missingActorExample = {
  actorId: 'rs_00000000000000000000000001',
  operatorReference: 'operator/example',
};

export const messageAttempts = trail('message.attempts', {
  description:
    'List a bounded page of delivery attempts for an actor-owned message',
  examples: [
    {
      error: 'NotFoundError',
      input: { ...missingActorExample, messageId: 'missing' },
      name: 'Missing local actor',
    },
  ],
  implementation: (
    input,
    context
  ): Result<
    { attempts: DeliveryAttempt[]; nextCursor: string | null },
    TrailsError
  > => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const listed = listMessageAttempts(services, actor.value, input);
    return listed.isErr()
      ? Result.err(listed.error)
      : Result.ok({
          attempts: listed.value.items,
          nextCursor: listed.value.nextCursor,
        });
  },
  input: z.object({
    ...operatorActorInput,
    after: z.string().min(1).optional().describe('Prior attempt ID cursor'),
    limit: pageLimitInput,
    messageId: messageIdInput,
  }),
  intent: 'read',
  output: z.object({
    attempts: z.array(attemptSchema),
    nextCursor: z.string().nullable(),
  }),
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});

export const attemptShow = trail('attempt.show', {
  description:
    'Show a delivery attempt with notification-claim, reconciliation, and retry-disposition evidence',
  examples: [
    {
      error: 'NotFoundError',
      input: { ...missingActorExample, attemptId: 'missing' },
      name: 'Missing local actor',
    },
  ],
  implementation: (
    input,
    context
  ): Result<
    {
      attempt: DeliveryAttempt;
      evidence: AttemptEvidencePage;
    },
    TrailsError
  > => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const shown = showAttempt(services, actor.value, input);
    return shown.isErr() ? Result.err(shown.error) : Result.ok(shown.value);
  },
  input: z.object({
    ...operatorActorInput,
    afterReconciliationId: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Return reconciliation evidence after this ID'),
    attemptId: z.string().min(1).describe('Delivery attempt ID'),
    evidenceLimit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(100)
      .describe('Maximum reconciliation records to return'),
  }),
  intent: 'read',
  output: z.object({
    attempt: attemptSchema,
    evidence: attemptEvidenceSchema,
  }),
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});

export const attemptReconcile = trail('attempt.reconcile', {
  description: 'Record bounded operator reconciliation evidence for an attempt',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        ...missingActorExample,
        attemptId: 'missing',
        result: 'unknown',
      },
      name: 'Missing local actor',
    },
  ],
  implementation: (input, context): Result<{ recorded: true }, TrailsError> => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const reconciled = reconcileAttempt(services, actor.value, input);
    return reconciled.isErr()
      ? Result.err(reconciled.error)
      : Result.ok({ recorded: true });
  },
  input: z.object({
    ...operatorActorInput,
    attemptId: z.string().min(1).describe('Delivery attempt ID'),
    result: z
      .enum(['consumed', 'not_consumed', 'unknown'])
      .describe('Observed provider consumption state'),
  }),
  intent: 'write',
  output: z.object({ recorded: z.literal(true) }),
  permit: { scopes: [dispatchScopes.message] },
  resources: [identityStoreResource],
});

export const attemptRetryAllow = trail('attempt.retry-allow', {
  description:
    'Record an explicit operator disposition allowing retry when no consumed evidence exists',
  examples: [
    {
      error: 'NotFoundError',
      input: { ...missingActorExample, attemptId: 'missing' },
      name: 'Missing local actor',
    },
  ],
  implementation: (input, context): Result<{ recorded: true }, TrailsError> => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const allowed = allowAttemptRetry(services, actor.value, input.attemptId);
    return allowed.isErr()
      ? Result.err(allowed.error)
      : Result.ok({ recorded: true });
  },
  input: z.object({
    ...operatorActorInput,
    attemptId: z.string().min(1).describe('Delivery attempt ID'),
  }),
  intent: 'write',
  output: z.object({ recorded: z.literal(true) }),
  permit: { scopes: [dispatchScopes.message] },
  resources: [identityStoreResource],
});
