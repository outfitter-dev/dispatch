import { Result, trail } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';

import { showMessage } from '../messaging/actions.js';
import { operatorPrincipal, withBoundActor } from '../messaging/context.js';
import {
  factSchema,
  messageIdInput,
  messageSchema,
  operatorActorInput,
  pageLimitInput,
} from '../messaging/schemas.js';
import { identityStoreResource } from '../services/identity.js';
import { inboxServicesFrom } from '../services/inbox.js';
import { dispatchScopes } from '../permits.js';

const showFields = {
  afterFactId: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Return facts after this fact ID'),
  factLimit: pageLimitInput.describe('Maximum facts to return'),
  messageId: messageIdInput,
};
const output = z.object({
  facts: z.array(factSchema),
  message: messageSchema,
  nextAfterFactId: z.number().int().nullable(),
});

export const messageShow = trail('message.show', {
  description: 'Show one actor-owned message and a bounded fact page',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        actorId: 'rs_00000000000000000000000001',
        messageId: 'missing',
        operatorReference: 'operator/example',
      },
      name: 'Missing local actor',
    },
  ],
  implementation: (
    input,
    context
  ): Result<z.infer<typeof output>, TrailsError> => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const shown = showMessage(services, actor.value, input);
    return shown.isErr() ? Result.err(shown.error) : Result.ok(shown.value);
  },
  input: z.object({ ...operatorActorInput, ...showFields }),
  intent: 'read',
  output,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});

export const createActorMessageShow = () =>
  trail('message.show', {
    description:
      'Show one message owned by the actor bound to this MCP process and a bounded fact page',
    implementation: (
      input,
      context
    ): Result<z.infer<typeof output>, TrailsError> => {
      const resolved = inboxServicesFrom(context);
      if (resolved.isErr()) {
        return resolved;
      }
      const services = resolved.value;
      return withBoundActor(services, context, (actor) => {
        const shown = showMessage(services, actor, input);
        return shown.isErr() ? Result.err(shown.error) : Result.ok(shown.value);
      });
    },
    input: z.object(showFields),
    intent: 'read',
    output,
    permit: { scopes: [dispatchScopes.read] },
    resources: [identityStoreResource],
  });
