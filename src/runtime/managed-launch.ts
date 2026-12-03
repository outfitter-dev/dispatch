import * as Trails from '@ontrails/core';

import { authorizeAgent } from '../admin/store.js';
import type { AuthorizeAgentInput } from '../admin/types.js';
import {
  normalizeOperatorReference,
  validateNativeSession,
} from '../admin/validation.js';
import { internalError } from '../store/identity/errors.js';
import { managedLaunchReservation } from '../store/identity/launch-reservation.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { RuntimeBinding } from '../store/identity/types.js';
import { transactionResult } from '../store/identity/transaction.js';
import type { OwnedWorkspace } from './rex-workspace.js';

export type ManagedLaunchRequest = AuthorizeAgentInput &
  Readonly<{
    cwd: string;
    idempotencyKey: string;
    workspace: OwnedWorkspace;
  }>;

export type ManagedLaunchTarget = Readonly<{
  canonicalConversationId: string;
  cwd: string;
  generation: number;
  nativeSessionId: string;
  profileKey: string;
  provider: 'claude' | 'codex';
  stationId: string;
  workspace: Omit<OwnedWorkspace, 'created'>;
}>;

export type RexLaunchReceipt = Readonly<{
  blockId: string;
  windowId: string;
  processPid: number;
  processGeneration: string;
}>;

export type RexLaunchWindow = Pick<RexLaunchReceipt, 'blockId' | 'windowId'>;

export type ManagedLaunchClient = Readonly<{
  /** Null guarantees the mutation was refused before creating a resource. */
  launch: (
    target: ManagedLaunchTarget,
    recordWindow: (window: RexLaunchWindow) => void
  ) => RexLaunchReceipt | null;
  verify: (target: ManagedLaunchTarget, runtime: RexLaunchReceipt) => boolean;
}>;

export type ManagedLaunchReceipt = ManagedLaunchTarget &
  Readonly<{
    created: boolean;
    runtime: RexLaunchReceipt;
  }>;

interface LaunchRow {
  intent: string;
  receipt: string | null;
  state: 'closed' | 'pending' | 'ready';
}

const migration = `CREATE TABLE IF NOT EXISTS managed_rex_launches (
  station_id TEXT NOT NULL REFERENCES stations(id),
  idempotency_key TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  generation INTEGER NOT NULL CHECK(generation > 0),
  intent TEXT NOT NULL,
  receipt TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'ready', 'closed')),
  PRIMARY KEY(station_id, idempotency_key),
  UNIQUE(conversation_id, generation),
  CHECK(state <> 'ready' OR receipt IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS managed_rex_launches_active_conversation
  ON managed_rex_launches(conversation_id) WHERE state <> 'closed';`;

const hold = (message: string) =>
  Trails.Result.err(new Trails.ConflictError(message));

const targetFor = (request: ManagedLaunchRequest): ManagedLaunchTarget => ({
  canonicalConversationId: request.canonicalConversationId,
  cwd: request.cwd,
  generation: request.expectedGeneration + 1,
  nativeSessionId: request.nativeSessionId,
  profileKey: request.profileKey,
  provider: request.provider,
  stationId: request.stationId,
  workspace: {
    instanceId: request.workspace.instanceId,
    server: request.workspace.server,
    sessionId: request.workspace.sessionId,
    sessionLabel: request.workspace.sessionLabel,
    starterBlockId: request.workspace.starterBlockId,
    starterWindowId: request.workspace.starterWindowId,
    stationId: request.workspace.stationId,
  },
});

const validReceipt = (receipt: RexLaunchReceipt): boolean =>
  receipt.blockId.startsWith('block:') &&
  receipt.windowId.startsWith('window:') &&
  Number.isSafeInteger(receipt.processPid) &&
  receipt.processPid > 0 &&
  receipt.processGeneration.length > 0;

const validateRequest = (
  request: ManagedLaunchRequest
): Trails.Result<string, Trails.TrailsError> => {
  if (
    !request.confirm ||
    !Number.isSafeInteger(request.expectedGeneration) ||
    request.expectedGeneration < 0 ||
    !request.cwd.startsWith('/') ||
    request.cwd.includes('\0') ||
    request.idempotencyKey.trim().length === 0 ||
    request.idempotencyKey.length > 256
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'A confirmed launch requires an absolute cwd, idempotency key, and nonnegative generation'
      )
    );
  }
  const native = validateNativeSession(request.nativeSessionId);
  if (native.isErr()) {
    return native;
  }
  const operator = normalizeOperatorReference(request.operatorReference);
  if (operator.isErr()) {
    return operator;
  }
  return normalizeOperatorReference(request.operatorReference);
};

const replayLaunch = (
  existing: LaunchRow,
  intent: string,
  binding: RuntimeBinding | null,
  target: ManagedLaunchTarget,
  client: ManagedLaunchClient
): Trails.Result<ManagedLaunchReceipt, Trails.TrailsError> => {
  if (
    existing.intent !== intent ||
    existing.state !== 'ready' ||
    existing.receipt === null ||
    binding?.generation !== target.generation ||
    binding.authority !== 'manage'
  ) {
    return hold(
      'The launch is unresolved, changed, or superseded. Reconcile its original receipt before retrying'
    );
  }
  const runtime: RexLaunchReceipt = JSON.parse(existing.receipt);
  if (!client.verify(target, runtime)) {
    return hold('The managed launch no longer matches its live runtime');
  }
  return Trails.Result.ok({ ...target, created: false, runtime });
};

const reserveLaunch = (
  identity: IdentityStore,
  request: ManagedLaunchRequest,
  target: ManagedLaunchTarget,
  intent: string
): Trails.Result<void, Trails.TrailsError> => {
  const database = identity.databaseConnection();
  return transactionResult(database, () => {
    const binding = identity.currentBinding(request.canonicalConversationId);
    if (binding.isErr()) {
      return binding;
    }
    if ((binding.value?.generation ?? 0) !== request.expectedGeneration) {
      return hold('Stale launch binding generation');
    }
    const claim = database.run(
      `INSERT INTO managed_rex_launches (station_id, idempotency_key, conversation_id, generation, intent)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [
        request.stationId,
        request.idempotencyKey,
        request.canonicalConversationId,
        target.generation,
        intent,
      ]
    );
    return claim.changes === 1
      ? Trails.Result.ok()
      : hold('Another launch already reserved this conversation generation');
  });
};

export const launchManagedAgent = (
  identity: IdentityStore,
  request: ManagedLaunchRequest,
  client: ManagedLaunchClient
): Trails.Result<ManagedLaunchReceipt, Trails.TrailsError> => {
  const validation = validateRequest(request);
  if (validation.isErr()) {
    return validation;
  }
  try {
    const database = identity.databaseConnection();
    const key = database
      .query<{ conversationId: string }, [string, string, string, string]>(
        'SELECT conversation_id AS conversationId FROM native_keys WHERE station_id = ? AND provider = ? AND profile_key = ? AND native_conversation_id = ?'
      )
      .get(
        request.stationId,
        request.provider,
        request.profileKey,
        request.nativeSessionId
      );
    if (
      key?.conversationId !== request.canonicalConversationId ||
      request.workspace.stationId !== request.stationId
    ) {
      return hold(
        'The native identity and workspace must belong to this conversation and station'
      );
    }
    const owned = database
      .query<{ sessionId: string }, [string, string, string, string, string]>(
        `SELECT session_id AS sessionId FROM managed_rex_workspaces
       WHERE station_id = ? AND server = ? AND instance_id = ? AND session_id = ? AND session_label = ?`
      )
      .get(
        request.stationId,
        request.workspace.server,
        request.workspace.instanceId,
        request.workspace.sessionId,
        request.workspace.sessionLabel
      );
    if (owned === null) {
      return hold('The workspace has no matching durable ownership record');
    }
    database.run(migration);
    const target = targetFor(request);
    const intent = JSON.stringify({
      operatorReference: validation.value,
      target,
    });
    const existing = database
      .query<LaunchRow, [string, string]>(
        'SELECT intent, receipt, state FROM managed_rex_launches WHERE station_id = ? AND idempotency_key = ?'
      )
      .get(request.stationId, request.idempotencyKey);
    const binding = identity.currentBinding(request.canonicalConversationId);
    if (binding.isErr()) {
      return binding;
    }
    if (existing !== null) {
      return replayLaunch(existing, intent, binding.value, target, client);
    }
    const claim = reserveLaunch(identity, request, target, intent);
    if (claim.isErr()) {
      return claim;
    }
    const saveReceipt = (receipt: RexLaunchWindow) => {
      database.run(
        'UPDATE managed_rex_launches SET receipt = ? WHERE station_id = ? AND idempotency_key = ?',
        [JSON.stringify(receipt), request.stationId, request.idempotencyKey]
      );
    };
    const runtime = client.launch(target, saveReceipt);
    if (runtime === null) {
      database.run(
        'DELETE FROM managed_rex_launches WHERE station_id = ? AND idempotency_key = ? AND state = ? AND receipt IS NULL',
        [request.stationId, request.idempotencyKey, 'pending']
      );
      return hold('Rex refused the launch before creating a resource');
    }
    // Retain returned ownership even when subsequent verification cannot finish.
    saveReceipt(runtime);
    if (!validReceipt(runtime) || !client.verify(target, runtime)) {
      return hold(
        'The launch receipt could not be verified and is held for reconciliation'
      );
    }
    return transactionResult(database, () => {
      const authorization = authorizeAgent(identity, {
        ...request,
        [managedLaunchReservation]: {
          generation: target.generation,
          idempotencyKey: request.idempotencyKey,
          stationId: request.stationId,
        },
        processPid: runtime.processPid,
        rexBlockId: runtime.blockId,
        rexInstanceId: target.workspace.instanceId,
        rexServer: target.workspace.server,
        rexSessionId: target.workspace.sessionId,
      });
      if (authorization.isErr()) {
        return authorization;
      }
      if (authorization.value.binding.generation !== target.generation) {
        return hold('The launch authorization generation changed');
      }
      const finalized = database.run(
        `UPDATE managed_rex_launches SET state = 'ready'
         WHERE station_id = ? AND idempotency_key = ? AND state = 'pending' AND receipt = ?`,
        [request.stationId, request.idempotencyKey, JSON.stringify(runtime)]
      );
      if (finalized.changes !== 1) {
        return hold(
          'The launch changed before its authorization was finalized'
        );
      }
      return Trails.Result.ok({ ...target, created: true, runtime });
    });
  } catch (error) {
    return Trails.Result.err(
      internalError(
        'Managed launch did not complete. Inspect the durable launch intent before retrying',
        error
      )
    );
  }
};
