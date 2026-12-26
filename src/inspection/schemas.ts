import { z } from 'zod';

const observationDimension = <T extends z.ZodType>(state: T) =>
  z.object({
    capturedAt: z.string().nullable(),
    lastKnownState: state,
    sequence: z.number().int().nonnegative().nullable(),
    state,
  });

export const observationEventSchema = z.object({
  byteEnd: z.number().int().nonnegative().nullable(),
  byteStart: z.number().int().nonnegative().nullable(),
  capturedAt: z.string(),
  conversationId: z.string().nullable(),
  eventName: z.string(),
  kind: z.enum(['disconnect', 'gap', 'native', 'rex']),
  metadata: z.record(
    z.string(),
    z.union([z.boolean(), z.number(), z.string()])
  ),
  provider: z.enum(['antigravity', 'claude', 'codex']).nullable(),
  recordHash: z.string().nullable(),
  recordedAt: z.string(),
  sequence: z.number().int().positive(),
  sourceGeneration: z.number().int().positive().nullable(),
  sourceId: z.number().int().positive().nullable(),
});

export const observationProjectionSchema = z.object({
  activity: observationDimension(
    z.enum(['boundary', 'interrupted', 'unknown', 'working'])
  ),
  attention: observationDimension(z.enum(['observed', 'unknown'])).extend({
    notificationType: z.string().nullable(),
  }),
  completion: z.object({
    completionSeq: z.number().int().nonnegative(),
    lastSeenCompletionSeq: z.number().int().nonnegative(),
    state: z.enum([
      'blocked',
      'done',
      'exited',
      'idle',
      'interrupted',
      'unknown',
      'working',
    ]),
  }),
  conversationId: z.string(),
  freshness: z.object({
    ageMs: z.number().nonnegative().nullable(),
    capturedAt: z.string().nullable(),
    stale: z.boolean(),
  }),
  health: z.enum(['degraded', 'healthy']),
  lastGapSequence: z.number().int().positive().nullable(),
  lastSequence: z.number().int().nonnegative(),
  presence: observationDimension(z.enum(['absent', 'present', 'unknown'])),
  task: z.object({ state: z.literal('unknown') }),
});

export const runtimeBindingSchema = z.object({
  authority: z.enum(['manage', 'observe']),
  boundAt: z.string(),
  endedAt: z.string().nullable(),
  generation: z.number().int().positive(),
  launchedCliVersion: z
    .string()
    .nullable()
    .describe('CLI version recorded when Dispatch launched this session'),
  nativeConversationId: z.string(),
  processPid: z.number().int().positive().nullable(),
  profileKey: z.string(),
  rexBlockId: z.string().nullable(),
  rexInstanceId: z.string().nullable(),
  rexServer: z.string().nullable(),
  rexSessionId: z.string().nullable(),
});

export const providerArchiveSchema = z.object({
  error: z.string().nullable(),
  status: z.enum(['failed', 'pending', 'synced', 'unsupported']),
  syncedAt: z.string().nullable(),
});

export const agentReadModelSchema = z.object({
  addresses: z
    .array(
      z.object({
        address: z
          .string()
          .describe('Host-qualified reference, as in <host>/<alias>'),
        alias: z.string(),
      })
    )
    .describe(
      'Up to 20 aliases of this agent, newest first. An address finds the agent; the canonical ID identifies it'
    ),
  archiveReason: z.string().nullable(),
  archivedAt: z.string().nullable(),
  capabilities: z.object({
    delivery: z.object({
      readiness: z.literal('requires-preflight'),
      requiresManage: z.literal(true),
      route: z.enum([
        'antigravity-acp',
        'codex-queue',
        'experimental-claude-channel',
      ]),
      scope: z.literal('local-default-profile'),
    }),
    inspection: z.literal(true),
  }),
  createdAt: z.string(),
  hostId: z.string(),
  hostName: z.string(),
  id: z.string(),
  nativeKeys: z.array(
    z.object({
      nativeConversationId: z.string(),
      profileKey: z.string(),
    })
  ),
  nativeKeysTruncated: z.boolean(),
  observation: observationProjectionSchema.nullable(),
  observationAvailability: z.enum(['absent', 'available']),
  parentId: z.string().nullable(),
  provider: z.enum(['antigravity', 'claude', 'codex']),
  providerArchive: providerArchiveSchema.nullable(),
  runtimeBinding: runtimeBindingSchema.nullable(),
  runtimeBindingAvailability: z.enum(['absent', 'persisted-unverified']),
});

export const agentListOutputSchema = z.object({
  agents: z.array(agentReadModelSchema),
  nextCursor: z.string().nullable(),
});

export const agentShowOutputSchema = z.object({
  agent: agentReadModelSchema,
  cliVersion: z
    .object({
      installedVersion: z.string().nullable(),
      launchedVersion: z.string(),
      outdated: z
        .boolean()
        .nullable()
        .describe(
          'Whether the session runs an older CLI than the one installed; null when unknown'
        ),
    })
    .nullable()
    .describe(
      'Launch-time CLI version compared with this host, for a session Dispatch launched here'
    ),
});

export type AgentShowOutput = z.infer<typeof agentShowOutputSchema>;

export const eventListOutputSchema = z.object({
  events: z.array(observationEventSchema),
  nextCursor: z.string().nullable(),
  throughSequence: z.number().int().nonnegative(),
});

export type AgentReadModel = z.infer<typeof agentReadModelSchema>;
export type AgentListOutput = z.infer<typeof agentListOutputSchema>;
export type EventListOutput = z.infer<typeof eventListOutputSchema>;
