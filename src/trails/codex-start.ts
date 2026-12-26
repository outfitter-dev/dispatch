import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import {
  DEFAULT_ONESHOT_WAIT_MS,
  DEFAULT_READINESS_TIMEOUT_MS,
  startColdCodexAgent,
} from '../runtime/codex-start.js';
import type { CodexStartReceipt } from '../runtime/codex-start.js';
import {
  DEFAULT_SCREEN_MAX_BYTES,
  DEFAULT_TRANSCRIPT_MAX_BYTES,
  HARD_SCREEN_MAX_BYTES,
  HARD_TRANSCRIPT_MAX_BYTES,
  inspectTerminalScreen,
  readBoundedLastAssistantTurn,
  readLatestActorReply,
} from '../runtime/output-visibility.js';
import type { TieredOutputResult } from '../runtime/output-visibility.js';
import { discoverRexCapabilities } from '../runtime/rex-capabilities.js';
import { createRexCodexStartClient } from '../runtime/rex-codex-start.js';
import {
  applyRoleTemplate,
  roleNameSchema,
} from '../runtime/role-templates.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import { identityStoreResource } from '../services/identity.js';
import { observationStoreFrom } from '../services/observations.js';
import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import { dispatchScopes } from '../permits.js';

const hostIdSchema = z
  .string()
  .regex(/^(ho|st)_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact host with an existing Dispatch-owned Rex workspace');

const conversationIdSchema = z
  .string()
  .regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact canonical agent conversation ID');

const startInput = z.object({
  alias: z
    .string()
    .trim()
    .regex(/^@?(?!rs_)[a-z0-9][a-z0-9._-]{0,79}$/i)
    .optional()
    .describe(
      'Optional 1-80 character name for the worker, unique among the Codex agents of the host. It never grants authority'
    ),
  confirm: z
    .boolean()
    .refine((value) => value, {
      error: 'Explicit operator confirmation must be true',
    })
    .describe('Confirm authority to cold-start a new Codex worker'),
  cwd: z
    .string()
    .startsWith('/')
    .refine((value) => !value.includes('\0'))
    .describe('Canonical absolute working directory for the new Codex worker'),
  hostId: hostIdSchema,
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Stable idempotency key for this cold-start invocation'),
  initialPrompt: z
    .string()
    .min(1)
    .max(65_536)
    .optional()
    .describe(
      'Optional opening prompt delivered only after the readiness gate succeeds'
    ),
  mode: z
    .enum(['interactive', 'oneshot'])
    .optional()
    .describe(
      'Worker mode: interactive (stays open, the default) or oneshot (persists markdown artifact and auto-closes)'
    ),
  oneshotWaitMs: z
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(DEFAULT_ONESHOT_WAIT_MS)
    .describe('Maximum short sync wait for oneshot output before closing'),
  operatorReference: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Reference to operator approval for starting this worker'),
  outliveParent: z
    .boolean()
    .default(false)
    .describe(
      'When true, keep this child worker running after its parent conversation ends'
    ),
  parentConversationId: conversationIdSchema
    .optional()
    .describe(
      'Optional orchestrating parent conversation that owns this child'
    ),
  placement: z
    .enum(['detached', 'float', 'window'])
    .optional()
    .describe(
      'Initial Rex placement: detached (headless block, the default), float (minimized floating layer), or window'
    ),
  readinessTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(120_000)
    .optional()
    .describe(
      `Readiness gate deadline waiting for SessionStart / OSC 7501 before returning firstMessageSent: false. The default is ${DEFAULT_READINESS_TIMEOUT_MS}`
    ),
  template: roleNameSchema
    .optional()
    .describe(
      "Role of the worker: the name of a Markdown file in the templates directory of the host's Dispatch configuration. Its instructions come before initialPrompt, and its settings apply where this call sets none. Leave the file as it is when you retry with the same idempotencyKey"
    ),
});

const startOutput = z.object({
  alias: z
    .string()
    .nullable()
    .describe('The name the worker got, or null when it has none'),
  artifactPath: z.string().nullable(),
  blockId: z.string(),
  canonicalConversationId: z.string().nullable(),
  created: z.boolean(),
  cwd: z.string(),
  firstMessageSent: z.boolean(),
  generation: z.number().int().positive().nullable(),
  hostId: z.string(),
  launchToken: z.string(),
  layerId: z.string().nullable(),
  mode: z.enum(['interactive', 'oneshot']),
  nativeSessionId: z.string().nullable(),
  outliveParent: z.boolean(),
  parentConversationId: z.string().nullable(),
  placement: z.enum(['detached', 'float', 'window']),
  processGeneration: z.string().nullable(),
  processPid: z.number().int().positive().nullable(),
  readiness: z.enum(['ready', 'timed_out']),
  windowId: z.string().nullable(),
});

const outputInput = z.object({
  blockId: z
    .string()
    .regex(/^block:[a-z0-9-]+$/)
    .optional()
    .describe('Target Rex block ID when mode is screen'),
  conversationId: conversationIdSchema
    .optional()
    .describe('Target canonical conversation ID when mode is reply'),
  hostId: hostIdSchema.optional(),
  maxBytes: z
    .number()
    .int()
    .min(256)
    .max(HARD_TRANSCRIPT_MAX_BYTES)
    .optional()
    .describe('Maximum UTF-8 bytes returned for transcript or screen modes'),
  mode: z
    .enum(['reply', 'transcript', 'screen'])
    .default('reply')
    .describe(
      'Tiered output read: reply (actor MCP message.reply primary), transcript (opt-in bounded last turn), or screen (explicit Rex terminal.format debug)'
    ),
  transcriptPath: z
    .string()
    .startsWith('/')
    .optional()
    .describe('Local provider transcript JSONL path when mode is transcript'),
});

const outputResultSchema = z.discriminatedUnion('source', [
  z.object({
    messageId: z.string().nullable(),
    source: z.literal('reply'),
    text: z.string().nullable(),
  }),
  z.object({
    bytesRead: z.number().int().nonnegative(),
    source: z.literal('transcript'),
    text: z.string().nullable(),
    truncated: z.boolean(),
    turnId: z.string().nullable(),
  }),
  z.object({
    blockId: z.string(),
    liveScreenOnly: z.boolean(),
    sessionId: z.string(),
    source: z.literal('screen'),
    text: z.string(),
    truncated: z.boolean(),
  }),
]);

const activeManagedBlockIds = (
  identity: IdentityStore,
  hostId: string
): ReadonlySet<string> => {
  const database = identity.databaseConnection();
  const table = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_launches'"
    )
    .get();
  if (table === null) {
    return new Set();
  }
  const rows = database
    .query<{ receipt: string }, [string]>(
      `SELECT receipt FROM managed_rex_launches
       WHERE host_id = ? AND state <> 'closed' AND receipt IS NOT NULL`
    )
    .all(hostId);
  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.receipt);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'blockId' in parsed &&
        typeof parsed.blockId === 'string'
      ) {
        ids.add(parsed.blockId);
      }
    } catch {
      // Ignore malformed receipts.
    }
  }
  return ids;
};

const runStart = async (
  request: z.infer<typeof startInput>,
  context: Trails.TrailContext
): Promise<Trails.Result<CodexStartReceipt, Trails.TrailsError>> => {
  try {
    const { template, ...asked } = request;
    const start = applyRoleTemplate(asked, template, context.env);
    if (start.isErr()) {
      return start;
    }
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.hostId);
    if (workspace.isErr()) {
      return workspace;
    }
    const observations = observationStoreFrom(context);
    const client = createRexCodexStartClient({
      identity,
      observations: observations.isOk() ? observations.value : undefined,
      server: workspace.value.server,
    });
    return await startColdCodexAgent(
      identity,
      { ...start.value, workspace: workspace.value },
      client,
      context.env
    );
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not start a new Codex worker', error)
    );
  }
};

const canonicalFilePath = (rawPath: string): string => {
  try {
    return realpathSync(rawPath);
  } catch {
    return resolve(rawPath);
  }
};

const isEnrolledTranscriptPath = (
  identity: IdentityStore,
  requestedPath: string,
  conversationId?: string
): boolean => {
  const database = identity.databaseConnection();
  const tableExists = database
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'observation_events'"
    )
    .get();
  if (tableExists === null) {
    return false;
  }
  const targetCanonical = canonicalFilePath(requestedPath);
  const rows =
    conversationId === undefined
      ? database
          .query<{ metadata_json: string }, []>(
            `SELECT metadata_json FROM observation_events
             WHERE kind = 'native' AND metadata_json LIKE '%transcript_path%'`
          )
          .all()
      : database
          .query<{ metadata_json: string }, [string]>(
            `SELECT metadata_json FROM observation_events
             WHERE conversation_id = ? AND kind = 'native' AND metadata_json LIKE '%transcript_path%'`
          )
          .all(conversationId);
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.metadata_json) as Record<string, unknown>;
      if (
        typeof parsed.transcript_path === 'string' &&
        canonicalFilePath(parsed.transcript_path) === targetCanonical
      ) {
        return true;
      }
    } catch {
      // Ignore malformed metadata rows.
    }
  }
  return false;
};

const runOutput = (
  request: z.infer<typeof outputInput>,
  context: Trails.TrailContext
): Trails.Result<TieredOutputResult, Trails.TrailsError> => {
  try {
    if (request.mode === 'reply') {
      if (!request.conversationId) {
        return Trails.Result.err(
          new Trails.ValidationError(
            'reply output mode requires a conversationId'
          )
        );
      }
      const identity = identityStoreResource.from(context);
      return readLatestActorReply(identity, request.conversationId);
    }

    if (request.mode === 'transcript') {
      if (!request.transcriptPath) {
        return Trails.Result.err(
          new Trails.ValidationError(
            'transcript output mode requires an explicit transcriptPath'
          )
        );
      }
      const identity = identityStoreResource.from(context);
      if (
        !isEnrolledTranscriptPath(
          identity,
          request.transcriptPath,
          request.conversationId
        )
      ) {
        return Trails.Result.err(
          new Trails.PermissionError(
            'Requested transcriptPath is not enrolled in Dispatch observation records'
          )
        );
      }
      return readBoundedLastAssistantTurn(request.transcriptPath, {
        maxBytes: Math.min(
          HARD_TRANSCRIPT_MAX_BYTES,
          request.maxBytes ?? DEFAULT_TRANSCRIPT_MAX_BYTES
        ),
      });
    }

    if (!request.hostId || !request.blockId) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'screen output mode requires hostId and blockId'
        )
      );
    }
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.hostId);
    if (workspace.isErr()) {
      return workspace;
    }
    const capabilities = discoverRexCapabilities(workspace.value.server);
    return inspectTerminalScreen(workspace.value.server, request.blockId, {
      authorizedBlockIds: activeManagedBlockIds(identity, request.hostId),
      authorizedSessionId: workspace.value.sessionId,
      capabilities,
      expectedInstanceId: workspace.value.instanceId,
      maxBytes: Math.min(
        HARD_SCREEN_MAX_BYTES,
        request.maxBytes ?? DEFAULT_SCREEN_MAX_BYTES
      ),
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not read tiered agent output', error)
    );
  }
};

export const runtimeAgentStart = Trails.trail('runtime.agent.start', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'Cold-start a fresh Codex worker in a detached or minimized-float Rex block with readiness gating, actor-MCP wiring, and parent ownership',
  idempotent: true,
  implementation: runStart,
  input: startInput,
  intent: 'write',
  output: startOutput,
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource],
});

export const runtimeAgentOutput = Trails.trail('runtime.agent.output', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'Read tiered agent output: actor reply (primary), opt-in bounded last turn from transcript_path, or explicit Rex terminal.format screen debug',
  implementation: runOutput,
  input: outputInput,
  intent: 'read',
  output: outputResultSchema,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});
