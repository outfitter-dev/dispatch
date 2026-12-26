import { Result, trail } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';

import {
  agentReferenceSchema,
  resolveAgentReference,
} from '../inspection/agent-reference.js';
import {
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  waitForAgentLifecycle,
} from '../runtime/event-wait.js';
import type { EventWaitResult } from '../runtime/event-wait.js';
import { identityStoreResource } from '../services/identity.js';
import { observationStoreFrom } from '../services/observations.js';
import { dispatchScopes } from '../permits.js';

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

const lifecycleEventKindSchema = z.enum([
  'message.delivered',
  'session.blocked',
  'session.exited',
  'session.replied',
  'session.started',
  'session.turn_stopped',
  'session.working',
]);

const lifecycleEventSchema = z.object({
  blockId: z.string().nullable(),
  completionSeq: z.number().int().nonnegative().nullable(),
  conversationId: z.string().nullable(),
  correlationId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
  eventId: z.string(),
  hostId: z.string(),
  kind: lifecycleEventKindSchema,
  occurredAt: z.string(),
  provider: z.enum(['antigravity', 'claude', 'codex']).nullable(),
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
  afterEventId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Lifecycle stream cursor (e.g. "obs:12,reply:3") when waiting across all workers without agentId'
    ),
  agentId: agentReferenceSchema
    .optional()
    .describe(
      'Agent to wait for (or the parent with children): canonical ID, unique ID prefix, or alias, as in <host>/<alias>; omit to stream global lifecycle events'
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
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Maximum lifecycle events returned in global lifecycle mode'),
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
    .optional()
    .describe(
      'Exact target lifecycle states to match, in place of done, blocked and exited (never matches unknown unless explicitly included)'
    ),
});

const eventWaitOutput = z.object({
  children: z.array(targetSnapshotSchema),
  elapsedMs: z.number().int().nonnegative(),
  events: z.array(lifecycleEventSchema).optional(),
  matched: z.boolean(),
  mode: z.enum(['children_all', 'children_any', 'lifecycle', 'single']),
  nextEventId: z.string().optional(),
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
    const identity = identityStoreResource.from(context);
    let { agentId } = input;
    if (agentId !== undefined) {
      const resolved = resolveAgentReference(identity, agentId);
      if (resolved.isErr()) {
        return Result.err(resolved.error);
      }
      agentId = resolved.value;
    }
    const waited = await waitForAgentLifecycle(
      identity,
      {
        ...input,
        agentId,
        until: input.until ?? ['done', 'blocked', 'exited'],
      },
      observations.value
    );
    return waited.isErr() ? Result.err(waited.error) : Result.ok(waited.value);
  },
  input: eventWaitInput,
  intent: 'read',
  output: eventWaitOutput,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});
