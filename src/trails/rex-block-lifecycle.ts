import * as Trails from '@ontrails/core';
import { z } from 'zod';

import {
  createRexBlockLifecycleClient,
  floatBoundsSchema,
  rexBlockIdSchema,
  rexClientIdSchema,
  rexLayerIdSchema,
  rexSessionIdSchema,
  rexWindowIdSchema,
} from '../runtime/rex-block-lifecycle.js';
import type {
  AttachBlockReceipt,
  DetachBlockReceipt,
  FocusBlockReceipt,
} from '../runtime/rex-block-lifecycle.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import { identityStoreResource } from '../services/identity.js';
import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import { ObservationStore } from '../store/observations/store.js';

const activeManagedBlockIds = (
  identity: IdentityStore,
  stationId: string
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
       WHERE station_id = ? AND state <> 'closed' AND receipt IS NOT NULL`
    )
    .all(stationId);
  const blockIds = new Set<string>();
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.receipt);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'blockId' in parsed &&
        typeof parsed.blockId === 'string' &&
        parsed.blockId.startsWith('block:')
      ) {
        blockIds.add(parsed.blockId);
      }
    } catch {
      // Ignore malformed receipts; they grant no block authority.
    }
  }
  return blockIds;
};

const stationIdSchema = z
  .string()
  .regex(/^st_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact station with an existing Dispatch-owned Rex workspace');

const attachInput = z.object({
  anchorBlockId: rexBlockIdSchema
    .optional()
    .describe('Placed anchor block ID for split attachment or floating lift'),
  blockId: rexBlockIdSchema.describe('Server-side Rex block ID to attach'),
  bounds: floatBoundsSchema
    .optional()
    .describe('Optional normalized floating-layer bounds [0..1]'),
  direction: z
    .enum(['horizontal', 'vertical'])
    .optional()
    .describe('Split direction when attaching in split mode'),
  focus: z.boolean().optional().describe('Whether to focus the attached block'),
  layerState: z
    .enum(['minimized', 'normal', 'toggle'])
    .optional()
    .describe('Target floating-layer state (defaults to toggle when floating)'),
  mode: z
    .enum(['float', 'split', 'transfer'])
    .default('float')
    .describe(
      'Attachment mode: float (toggle/lift floating layer), split (anchored move_block), or transfer (session.transfer_window)'
    ),
  ratio: z
    .number()
    .gt(0)
    .lt(1)
    .optional()
    .describe('Split ratio between 0 and 1 when attaching in split mode'),
  side: z
    .enum(['after', 'before'])
    .optional()
    .describe('Split side relative to anchorBlockId'),
  stationId: stationIdSchema,
  toSessionId: rexSessionIdSchema
    .optional()
    .describe('Destination Rex session ID when mode is transfer'),
});

const attachOutput = z.object({
  action: z.enum(['floated', 'minimized', 'split', 'transferred']),
  blockId: rexBlockIdSchema,
  layerId: rexLayerIdSchema.nullable(),
  layerState: z.enum(['minimized', 'normal']).nullable(),
  sessionId: rexSessionIdSchema,
  windowId: rexWindowIdSchema.nullable(),
});

const detachInput = z.object({
  blockId: rexBlockIdSchema.describe(
    'Server-side Rex block ID to detach or minimize without stopping its process'
  ),
  mode: z
    .enum(['detach', 'minimize'])
    .default('detach')
    .describe(
      'Park mode: detach (session.detach_block) or minimize (floating layer minimized)'
    ),
  stationId: stationIdSchema,
});

const detachOutput = z.object({
  action: z.enum(['detached', 'minimized']),
  blockId: rexBlockIdSchema,
  layerId: rexLayerIdSchema.nullable(),
  sessionId: rexSessionIdSchema,
  windowId: rexWindowIdSchema.nullable(),
});

const focusInput = z.object({
  blockId: rexBlockIdSchema.describe(
    'Server-side Rex block ID resolved transfer-safely via target.resolve'
  ),
  clientAction: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Optional single-shot client.perform action name for decoupled client surfacing'
    ),
  clientId: rexClientIdSchema
    .optional()
    .describe('Optional target Rex client ID for decoupled surfacing'),
  clientTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(15_000)
    .optional()
    .describe('Timeout for the single-shot client.perform surfacing call'),
  stationId: stationIdSchema,
});

const clientSurfaceOutput = z.object({
  action: z.string().nullable(),
  attempted: z.boolean(),
  clientId: rexClientIdSchema.nullable(),
  performedBy: z.string().nullable(),
  retried: z.literal(false),
  status: z.enum([
    'failed',
    'performed',
    'skipped',
    'timed_out',
    'unavailable',
    'unsupported_action',
  ]),
});

const focusOutput = z.object({
  blockId: rexBlockIdSchema,
  clientSurface: clientSurfaceOutput,
  layerId: rexLayerIdSchema.nullable(),
  restoredLayer: z.boolean(),
  sessionId: rexSessionIdSchema,
  windowId: rexWindowIdSchema,
});

const attach = (
  request: z.infer<typeof attachInput>,
  context: Trails.TrailContext
): Trails.Result<AttachBlockReceipt, Trails.TrailsError> => {
  try {
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.stationId);
    if (workspace.isErr()) {
      return workspace;
    }
    const client = createRexBlockLifecycleClient(workspace.value.server);
    return client.attach({
      anchorBlockId: request.anchorBlockId,
      authorizedBlockIds: activeManagedBlockIds(identity, request.stationId),
      authorizedSessionId: workspace.value.sessionId,
      blockId: request.blockId,
      bounds: request.bounds,
      direction: request.direction,
      expectedInstanceId: workspace.value.instanceId,
      focus: request.focus,
      layerState: request.layerState,
      mode: request.mode,
      ratio: request.ratio,
      side: request.side,
      toSessionId: request.toSessionId,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not attach the requested Rex block', error)
    );
  }
};

const detach = (
  request: z.infer<typeof detachInput>,
  context: Trails.TrailContext
): Trails.Result<DetachBlockReceipt, Trails.TrailsError> => {
  try {
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.stationId);
    if (workspace.isErr()) {
      return workspace;
    }
    const client = createRexBlockLifecycleClient(workspace.value.server);
    return client.detach({
      authorizedBlockIds: activeManagedBlockIds(identity, request.stationId),
      authorizedSessionId: workspace.value.sessionId,
      blockId: request.blockId,
      expectedInstanceId: workspace.value.instanceId,
      mode: request.mode,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not detach the requested Rex block', error)
    );
  }
};

const markBoundBlockConversationsSeen = (
  identity: IdentityStore,
  blockId: string
): void => {
  const rows = identity
    .databaseConnection()
    .query<{ conversation_id: string }, [string]>(
      `SELECT DISTINCT conversation_id FROM runtime_bindings
       WHERE rex_block_id = ? AND ended_at IS NULL`
    )
    .all(blockId);
  if (rows.length === 0) {
    return;
  }
  const observations = new ObservationStore(identity);
  for (const row of rows) {
    observations.markConversationSeen(row.conversation_id);
  }
};

const focus = (
  request: z.infer<typeof focusInput>,
  context: Trails.TrailContext
): Trails.Result<FocusBlockReceipt, Trails.TrailsError> => {
  try {
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.stationId);
    if (workspace.isErr()) {
      return workspace;
    }
    const client = createRexBlockLifecycleClient(workspace.value.server);
    const focused = client.focus({
      authorizedBlockIds: activeManagedBlockIds(identity, request.stationId),
      authorizedSessionId: workspace.value.sessionId,
      blockId: request.blockId,
      expectedInstanceId: workspace.value.instanceId,
      surfaceClient:
        request.clientAction === undefined
          ? undefined
          : {
              action: request.clientAction,
              clientId: request.clientId,
              timeoutMs: request.clientTimeoutMs,
            },
    });
    if (focused.isOk()) {
      markBoundBlockConversationsSeen(identity, request.blockId);
    }
    return focused;
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not focus the requested Rex block', error)
    );
  }
};

export const runtimeAgentAttach = Trails.trail('runtime.agent.attach', {
  description:
    'Attach, float-toggle, split-place, or transfer a live Rex agent block without restarting its process',
  implementation: attach,
  input: attachInput,
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: attachOutput,
  permit: 'public',
  resources: [identityStoreResource],
});

export const runtimeAgentDetach = Trails.trail('runtime.agent.detach', {
  description:
    'Detach or minimize a live Rex agent block while keeping its process running',
  idempotent: true,
  implementation: detach,
  input: detachInput,
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: detachOutput,
  permit: 'public',
  resources: [identityStoreResource],
});

export const runtimeAgentFocus = Trails.trail('runtime.agent.focus', {
  description:
    'Resolve a block’s current session via target.resolve, focus it on the server, and optionally invoke single-shot client surfacing',
  idempotent: true,
  implementation: focus,
  input: focusInput,
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: focusOutput,
  permit: 'public',
  resources: [identityStoreResource],
});
