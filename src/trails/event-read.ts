import { Result, trail } from '@ontrails/core';
import { z } from 'zod';

import {
  agentReferenceSchema,
  resolveAgentReference,
} from '../inspection/agent-reference.js';
import { boundedCursorSchema } from '../inspection/cursor.js';
import { InspectionReader } from '../inspection/reader.js';
import { eventListOutputSchema } from '../inspection/schemas.js';
import type { EventListOutput } from '../inspection/schemas.js';
import { identityStoreResource } from '../services/identity.js';
import { observationStoreFrom } from '../services/observations.js';
import { dispatchScopes } from '../permits.js';

export const eventList = trail('event.list', {
  description:
    'List a bounded fixed-snapshot event timeline for one local agent, found by ID or alias',
  examples: [
    {
      error: 'NotFoundError',
      input: { agentId: 'rs_00000000000000000000000001' },
      name: 'Unknown agent timeline',
    },
  ],
  implementation: (input, context): Result<EventListOutput, Error> => {
    const observations = observationStoreFrom(context);
    if (observations.isErr()) {
      return Result.err(observations.error);
    }
    const identity = identityStoreResource.from(context);
    const agentId = resolveAgentReference(identity, input.agentId);
    if (agentId.isErr()) {
      return Result.err(agentId.error);
    }
    const listed = new InspectionReader(
      identity,
      observations.value
    ).listEvents({
      conversationId: agentId.value,
      cursor: input.cursor,
      limit: input.limit,
    });
    return listed.isErr() ? Result.err(listed.error) : Result.ok(listed.value);
  },
  input: z.object({
    agentId: agentReferenceSchema,
    cursor: boundedCursorSchema
      .optional()
      .describe('Opaque continuation cursor from the preceding timeline page'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(100)
      .describe('Maximum timeline events to return, from 1 through 200'),
  }),
  intent: 'read',
  output: eventListOutputSchema,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});
