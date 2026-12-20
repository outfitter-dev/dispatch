import * as Trails from '@ontrails/core';
import { z } from 'zod';

import {
  DEFAULT_GRACEFUL_STOP_TIMEOUT_MS,
  stopManagedAgent,
} from '../runtime/agent-stop.js';
import type { StopAgentReceipt } from '../runtime/agent-stop.js';
import { createRexAgentStopClient } from '../runtime/rex-agent-stop.js';
import {
  rexBlockIdSchema,
  rexSessionIdSchema,
} from '../runtime/rex-block-lifecycle.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import { providerArchiveSchema } from '../inspection/schemas.js';
import { providerArchiveResource } from '../providers/archive.js';
import { identityStoreResource } from '../services/identity.js';
import { observationStoreFrom } from '../services/observations.js';
import { internalError } from '../store/identity/errors.js';
import { dispatchScopes } from '../permits.js';

const hostIdSchema = z
  .string()
  .regex(/^(ho|st)_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact host with an existing Dispatch-owned Rex workspace');

const conversationIdSchema = z
  .string()
  .regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact canonical agent conversation ID to stop');

const stopInput = z.object({
  archive: z
    .boolean()
    .default(false)
    .describe(
      'Also archive the agent once it has stopped (on an armed stop, when the teardown runs)'
    ),
  armAtTurnEnd: z
    .boolean()
    .default(false)
    .describe(
      'When true and the agent is mid-turn, arm Stop-hook teardown instead of interrupting active work'
    ),
  confirm: z
    .boolean()
    .refine((value) => value, {
      error: 'Explicit operator confirmation must be true',
    })
    .describe('Confirm authority to stop this live managed agent session'),
  conversationId: conversationIdSchema,
  expectedBlockId: rexBlockIdSchema.describe(
    'Exact Rex block ID currently bound to this conversation'
  ),
  expectedInstanceId: z
    .string()
    .min(1)
    .max(128)
    .describe('Exact Rex server instance ID hosting the live block'),
  expectedProcessGeneration: z
    .string()
    .min(1)
    .max(128)
    .describe('Exact live process generation observed on the target block'),
  expectedProcessPid: z
    .number()
    .int()
    .positive()
    .describe('Exact live process PID observed on the target block'),
  expectedSessionId: rexSessionIdSchema.describe(
    'Expected Rex session ID (transfer-safe across sessions on the same instance)'
  ),
  force: z
    .boolean()
    .default(false)
    .describe(
      'Explicit forced block.close for stuck sessions, bypassing active-turn and inbox checks'
    ),
  gracefulTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(DEFAULT_GRACEFUL_STOP_TIMEOUT_MS)
    .describe('Wait timeout for cross-session block absence confirmation'),
  hostId: hostIdSchema,
  operatorReference: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Reference to operator approval for stopping this session'),
});

const stopOutput = z.object({
  action: z.enum(['armed', 'forced', 'graceful']),
  archiveError: z.string().nullable(),
  archived: z.boolean(),
  armed: z.boolean(),
  blockId: z.string(),
  childrenStopped: z.array(
    z.object({
      action: z.enum(['already_absent', 'failed', 'stopped']),
      childConversationId: z.string(),
      reason: z.string().optional(),
    })
  ),
  confirmedAbsent: z.boolean(),
  conversationId: z.string(),
  exitMethod: z.enum(['force_close', 'none', 'send_and_enter', 'send_submit']),
  historyPreserved: z.literal(true),
  providerArchive: providerArchiveSchema.nullable(),
  sessionId: z.string(),
  tombstoned: z.boolean(),
});

const runStop = async (
  request: z.infer<typeof stopInput>,
  context: Trails.TrailContext
): Promise<Trails.Result<StopAgentReceipt, Trails.TrailsError>> => {
  try {
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.hostId);
    if (workspace.isErr()) {
      return workspace;
    }
    const observations = observationStoreFrom(context);
    if (observations.isErr()) {
      return observations;
    }
    const client = createRexAgentStopClient(workspace.value.server);
    return await stopManagedAgent(
      identity,
      request,
      client,
      observations.value,
      {
        env: context.env ?? {},
        registry: providerArchiveResource.from(context),
      }
    );
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not stop the requested managed agent', error)
    );
  }
};

export const runtimeAgentStop = Trails.trail('runtime.agent.stop', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'Safely stop a live managed agent session via graceful /exit, Stop-hook turn-boundary arming, or explicit --force block close with cross-session absence confirmation',
  implementation: runStop,
  input: stopInput,
  intent: 'write',
  output: stopOutput,
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource, providerArchiveResource],
});
