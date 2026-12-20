import { Result, trail } from '@ontrails/core';
import { z } from 'zod';

import { boundedCursorSchema } from '../inspection/cursor.js';
import { InspectionReader } from '../inspection/reader.js';
import {
  agentListOutputSchema,
  agentShowOutputSchema,
} from '../inspection/schemas.js';
import type { AgentListOutput, AgentReadModel } from '../inspection/schemas.js';
import { identityStoreResource } from '../services/identity.js';
import { observationStoreFrom } from '../services/observations.js';
import { dispatchScopes } from '../permits.js';

const cursorInput = boundedCursorSchema
  .optional()
  .describe('Opaque continuation cursor from the preceding page');

const readerFrom = (context: Parameters<typeof observationStoreFrom>[0]) => {
  const observations = observationStoreFrom(context);
  return observations.isErr()
    ? observations
    : observations.map(
        (store) =>
          new InspectionReader(identityStoreResource.from(context), store)
      );
};

export const agentList = trail('agent.list', {
  description:
    'List a bounded snapshot of locally registered agents and evidence-qualified state; archived agents are hidden unless requested',
  examples: [
    {
      expected: { agents: [], nextCursor: null },
      input: {},
      name: 'Empty local inventory',
    },
  ],
  implementation: (input, context): Result<AgentListOutput, Error> => {
    const reader = readerFrom(context);
    if (reader.isErr()) {
      return Result.err(reader.error);
    }
    const listed = reader.value.listAgents({
      cursor: input.cursor,
      includeArchived: input.includeArchived,
      limit: input.limit,
    });
    return listed.isErr() ? Result.err(listed.error) : Result.ok(listed.value);
  },
  input: z.object({
    cursor: cursorInput,
    includeArchived: z
      .boolean()
      .default(false)
      .describe(
        'Include archived agents; a cursor only continues the listing it came from'
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(20)
      .describe('Maximum agents to return, from 1 through 50'),
  }),
  intent: 'read',
  output: agentListOutputSchema,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});

export const agentShow = trail('agent.show', {
  description:
    'Show one exact local agent identity, native scope, binding, and observation state',
  examples: [
    {
      error: 'NotFoundError',
      input: { id: 'rs_00000000000000000000000001' },
      name: 'Unknown agent',
    },
  ],
  implementation: (
    input,
    context
  ): Result<{ agent: AgentReadModel }, Error> => {
    const reader = readerFrom(context);
    if (reader.isErr()) {
      return Result.err(reader.error);
    }
    const shown = reader.value.showAgent(input.id);
    return shown.isErr()
      ? Result.err(shown.error)
      : Result.ok({ agent: shown.value });
  },
  input: z.object({
    id: z
      .string()
      .regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
      .describe('Exact canonical agent conversation ID'),
  }),
  intent: 'read',
  output: agentShowOutputSchema,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});
