import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';

import * as Trails from '@ontrails/core';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import { createRexBlockLifecycleClient } from './rex-block-lifecycle.js';
import type {
  ClientSurfaceReceipt,
  RexBlockLifecycleClient,
} from './rex-block-lifecycle.js';
import { getOwnedRexWorkspace } from './rex-workspace.js';

export const DEFAULT_HANDOFF_CLIENT_ACTION = 'session.select';
export const DEFAULT_HANDOFF_CLIENT_TIMEOUT_MS = 3000;

export const migrateAttentionHandoffs = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS managed_attention_handoffs (
      id TEXT PRIMARY KEY,
      station_id TEXT NOT NULL REFERENCES stations(id),
      conversation_id TEXT REFERENCES conversations(id),
      block_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      window_id TEXT NOT NULL,
      layer_id TEXT,
      requested_by TEXT NOT NULL,
      reason TEXT NOT NULL,
      client_id TEXT,
      client_action TEXT,
      client_surface_status TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT
  `);
  database.run(`
    CREATE INDEX IF NOT EXISTS managed_attention_handoffs_station_created
      ON managed_attention_handoffs(station_id, created_at DESC)
  `);
};

export type AttentionHandoffRequest = Readonly<{
  blockId: string;
  clientAction?: string;
  clientId?: string;
  clientTimeoutMs?: number;
  confirm: boolean;
  conversationId?: string;
  floatIfDetached?: boolean;
  reason: string;
  requestedBy: string;
  stationId: string;
}>;

export type AttentionHandoffReceipt = Readonly<{
  attachedAction: 'already_placed' | 'floated';
  blockId: string;
  clientSurface: ClientSurfaceReceipt;
  conversationId: string | null;
  createdAt: string;
  handoffId: string;
  layerId: string | null;
  reason: string;
  requestedBy: string;
  restoredLayer: boolean;
  sessionId: string;
  stationId: string;
  windowId: string;
}>;

export type AttentionHandoffAuditRow = Readonly<{
  blockId: string;
  clientAction: string | null;
  clientId: string | null;
  clientSurfaceStatus: string;
  conversationId: string | null;
  createdAt: string;
  id: string;
  layerId: string | null;
  reason: string;
  requestedBy: string;
  sessionId: string;
  stationId: string;
  windowId: string;
}>;

interface HandoffDbRow {
  block_id: string;
  client_action: string | null;
  client_id: string | null;
  client_surface_status: string;
  conversation_id: string | null;
  created_at: string;
  id: string;
  layer_id: string | null;
  reason: string;
  requested_by: string;
  session_id: string;
  station_id: string;
  window_id: string;
}

const activeManagedBlockIds = (
  identity: IdentityStore,
  stationId: string
): ReadonlySet<string> => {
  const database = identity.databaseConnection();
  const blockIds = new Set<string>();
  const launchesTable = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_launches'"
    )
    .get();
  if (launchesTable !== null) {
    const rows = database
      .query<{ receipt: string }, [string]>(
        `SELECT receipt FROM managed_rex_launches
         WHERE station_id = ? AND state <> 'closed' AND receipt IS NOT NULL`
      )
      .all(stationId);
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
        // Ignore malformed receipts.
      }
    }
  }
  const bindings = database
    .query<{ rex_block_id: string }, [string]>(
      `SELECT DISTINCT rb.rex_block_id
       FROM runtime_bindings rb
       JOIN conversations c ON c.id = rb.conversation_id
       WHERE c.station_id = ? AND rb.ended_at IS NULL AND rb.rex_block_id IS NOT NULL`
    )
    .all(stationId);
  for (const row of bindings) {
    blockIds.add(row.rex_block_id);
  }
  return blockIds;
};

const validateHandoffRequest = (
  request: AttentionHandoffRequest
): Trails.Result<void, Trails.ValidationError> => {
  if (!request.confirm) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Guarded attention handoff requires confirm: true'
      )
    );
  }
  if (!request.blockId.startsWith('block:')) {
    return Trails.Result.err(
      new Trails.ValidationError('blockId must be a valid Rex block:* ID')
    );
  }
  if (
    request.reason.trim().length === 0 ||
    request.requestedBy.trim().length === 0
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Attention handoff requires non-empty requestedBy and reason'
      )
    );
  }
  return Trails.Result.ok();
};

/**
 * Guarded agent-to-human attention handoff:
 * 1. Verifies workspace ownership & block authority.
 * 2. Attaches/floats and focuses the live block server-side (tracked by stable
 *    `block_id`, transfer-safe across sessions via `target.resolve`).
 * 3. Invokes decoupled single-shot `client.perform` on the target Rex client
 *    (NEVER retrying on timeout so duplicate opens cannot happen).
 * 4. Persists a durable audit record in SQLite.
 */
export const handoffAttentionToHuman = (
  identity: IdentityStore,
  request: AttentionHandoffRequest,
  options: Readonly<{
    authorizedBlockIds?: ReadonlySet<string>;
    client?: RexBlockLifecycleClient;
  }> = {}
): Trails.Result<AttentionHandoffReceipt, Trails.TrailsError> => {
  const valid = validateHandoffRequest(request);
  if (valid.isErr()) {
    return valid;
  }
  try {
    const workspace = getOwnedRexWorkspace(identity, request.stationId);
    if (workspace.isErr()) {
      return workspace;
    }
    const authorizedBlockIds =
      options.authorizedBlockIds ??
      activeManagedBlockIds(identity, request.stationId);
    const client =
      options.client ?? createRexBlockLifecycleClient(workspace.value.server);

    let attachedAction: 'already_placed' | 'floated' = 'already_placed';
    if (request.floatIfDetached !== false) {
      const attached = client.attach({
        authorizedBlockIds,
        authorizedSessionId: workspace.value.sessionId,
        blockId: request.blockId,
        expectedInstanceId: workspace.value.instanceId,
        focus: true,
        layerState: 'normal',
        mode: 'float',
      });
      if (attached.isOk()) {
        attachedAction = 'floated';
      }
    }

    const clientAction = request.clientAction ?? DEFAULT_HANDOFF_CLIENT_ACTION;
    const focused = client.focus({
      authorizedBlockIds,
      authorizedSessionId: workspace.value.sessionId,
      blockId: request.blockId,
      expectedInstanceId: workspace.value.instanceId,
      surfaceClient: {
        action: clientAction,
        clientId: request.clientId,
        timeoutMs: request.clientTimeoutMs ?? DEFAULT_HANDOFF_CLIENT_TIMEOUT_MS,
      },
    });
    if (focused.isErr()) {
      return focused;
    }

    const handoffId = `hof_${randomBytes(12).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const database = identity.databaseConnection();
    migrateAttentionHandoffs(database);
    database.run(
      `INSERT INTO managed_attention_handoffs(
         id, station_id, conversation_id, block_id, session_id, window_id,
         layer_id, requested_by, reason, client_id, client_action,
         client_surface_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        handoffId,
        request.stationId,
        request.conversationId ?? null,
        focused.value.blockId,
        focused.value.sessionId,
        focused.value.windowId,
        focused.value.layerId,
        request.requestedBy.trim(),
        request.reason.trim(),
        focused.value.clientSurface.clientId,
        focused.value.clientSurface.action,
        focused.value.clientSurface.status,
        createdAt,
      ]
    );

    return Trails.Result.ok({
      attachedAction,
      blockId: focused.value.blockId,
      clientSurface: focused.value.clientSurface,
      conversationId: request.conversationId ?? null,
      createdAt,
      handoffId,
      layerId: focused.value.layerId,
      reason: request.reason.trim(),
      requestedBy: request.requestedBy.trim(),
      restoredLayer: focused.value.restoredLayer,
      sessionId: focused.value.sessionId,
      stationId: request.stationId,
      windowId: focused.value.windowId,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not complete guarded attention handoff', error)
    );
  }
};

export const listAttentionHandoffs = (
  identity: IdentityStore,
  stationId: string,
  limit = 50
): readonly AttentionHandoffAuditRow[] => {
  const database = identity.databaseConnection();
  migrateAttentionHandoffs(database);
  return database
    .query<HandoffDbRow, [string, number]>(
      `SELECT * FROM managed_attention_handoffs
       WHERE station_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    )
    .all(stationId, Math.max(1, Math.min(200, limit)))
    .map((row) => ({
      blockId: row.block_id,
      clientAction: row.client_action,
      clientId: row.client_id,
      clientSurfaceStatus: row.client_surface_status,
      conversationId: row.conversation_id,
      createdAt: row.created_at,
      id: row.id,
      layerId: row.layer_id,
      reason: row.reason,
      requestedBy: row.requested_by,
      sessionId: row.session_id,
      stationId: row.station_id,
      windowId: row.window_id,
    }));
};
