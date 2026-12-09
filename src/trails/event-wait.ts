import { Result, trail } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';

import {
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  waitForAgentLifecycle,
} from '../runtime/event-wait.js';
import type { EventWaitResult } from '../runtime/event-wait.js';
import { identityStoreResource } from '../services/identity.js';
import { observationStoreFrom } from '../services/observations.js';

const lifecycleStateSchema = z.enum([
  'blocked',
  'done',
  'exited',
  'idle',
  'interrupted',
  'unknown',
  'working',
]);

const targetSnapshotSchema = z.object({
  blockId: z.string().nullable(),
  completionSeq: z.number().int().nonnegative(),
  conversationId: z.string(),
  lastSeenCompletionSeq: z.number().int().nonnegative(),
  matched: z.boolean(),
  screenText: z.string().nullable().optional(),
  sessionId: z.string().nullable(),
  state: lifecycleStateSchema,
  transcriptText: z.string().nullable().optional(),
});

const eventWaitInput = z.object({
  afterCompletionSeq: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Require completion_seq strictly greater than this value when matching done'
    ),
  agentId: z
    .string()
    .regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe(
      'Exact canonical agent conversation ID (or parent ID with children)'
    ),
  children: z
    .enum(['all', 'any'])
    .optional()
    .describe('Wait on owned child workers of agentId (all or any)'),
  includeScreen: z
    .boolean()
    .default(false)
    .describe(
      'Explicitly capture com.superlogical.terminal.format debug screen output on return'
    ),
  includeTranscript: z
    .boolean()
    .default(false)
    .describe(
      'Opt-in bounded read of the last assistant turn from transcript_path on return'
    ),
  pollIntervalMs: z
    .number()
    .int()
    .min(10)
    .max(5000)
    .default(DEFAULT_WAIT_POLL_MS)
    .describe('Polling interval in milliseconds while waiting'),
  timeoutMs: z
    .number()
    .int()
    .min(10)
    .max(300_000)
    .default(DEFAULT_WAIT_TIMEOUT_MS)
    .describe(
      'Bounded check-in timeout; returns timedOut: true with handle and current state without stopping the worker'
    ),
  until: z
    .array(lifecycleStateSchema)
    .min(1)
    .default(['done', 'blocked', 'exited'])
    .describe(
      'Exact target lifecycle states to match (never matches unknown unless explicitly included)'
    ),
});

const eventWaitOutput = z.object({
  children: z.array(targetSnapshotSchema),
  elapsedMs: z.number().int().nonnegative(),
  matched: z.boolean(),
  mode: z.enum(['children_all', 'children_any', 'single']),
  target: targetSnapshotSchema,
  timedOut: z.boolean(),
  until: z.array(lifecycleStateSchema),
});

export const eventWait = trail('event.wait', {
  description:
    'Wait up to a bounded check-in timeout for an agent or its owned children to reach exact lifecycle states (completion_seq-aware)',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        agentId: 'rs_00000000000000000000000001',
        timeoutMs: 50,
        until: ['done', 'blocked', 'exited'],
      },
      name: 'Unknown agent wait',
    },
  ],
  implementation: async (
    input,
    context
  ): Promise<Result<EventWaitResult, TrailsError>> => {
    const observations = observationStoreFrom(context);
    if (observations.isErr()) {
      return Result.err(observations.error);
    }
    const waited = await waitForAgentLifecycle(
      identityStoreResource.from(context),
      input,
      observations.value
    );
    return waited.isErr() ? Result.err(waited.error) : Result.ok(waited.value);
  },
  input: eventWaitInput,
  intent: 'read',
  output: eventWaitOutput,
  permit: 'public',
  resources: [identityStoreResource],
});
