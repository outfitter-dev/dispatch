import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { authorizeAgent } from '../admin/store.js';
import type { AuthorizeAgentInput } from '../admin/types.js';
import {
  normalizeOperatorReference,
  validateNativeSession,
} from '../admin/validation.js';
import { internalError } from '../store/identity/errors.js';
import { managedLaunchReservation } from '../store/identity/launch-reservation.js';
import { normalizeLegacyStationIntentJson } from '../store/identity/host-migration.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { RuntimeBinding } from '../store/identity/types.js';
import { transactionResult } from '../store/identity/transaction.js';
import { handOffUnsentRequests } from '../store/inbox/restart-handoff.js';
import { moveLaunchToken } from './codex-start.js';
import type { OwnedWorkspace } from './rex-workspace.js';
import { migrateManagedLaunches } from './managed-launch-schema.js';

export type RexLaunchPlacement = 'detached' | 'float' | 'window';

export type ManagedLaunchRequest = AuthorizeAgentInput &
  Readonly<{
    cwd: string;
    idempotencyKey: string;
    placement?: RexLaunchPlacement;
    /**
     * The session was restarted, not merely launched again. Requests for the
     * previous generation that were never submitted then go to the new one.
     */
    restart?: boolean;
    /**
     * The launch token of a worker that Dispatch started. Its actor tools then
     * act for the new generation as soon as that is authorized.
     */
    workerLaunchToken?: string;
    workspace: OwnedWorkspace;
  }>;

export type ManagedLaunchTarget = Readonly<{
  canonicalConversationId: string;
  cwd: string;
  generation: number;
  launchKind?: 'cold_start' | 'resume';
  nativeSessionId: string;
  placement?: RexLaunchPlacement;
  profileKey: string;
  provider: 'claude' | 'codex';
  hostId: string;
  workspace: Omit<OwnedWorkspace, 'created'>;
}>;

export type RexLaunchReceipt = Readonly<{
  blockId: string;
  /** Version the launched CLI reported, when it could be read. */
  cliVersion?: string;
  layerId?: string | null;
  placement?: RexLaunchPlacement;
  windowId: string | null;
  processPid: number;
  processGeneration: string;
}>;

export type RexLaunchWindow = Pick<
  RexLaunchReceipt,
  'blockId' | 'layerId' | 'placement' | 'windowId'
>;

export type ManagedLaunchClient = Readonly<{
  /** Null guarantees the mutation was refused before creating a resource. */
  launch: (
    target: ManagedLaunchTarget,
    recordWindow: (
      window: RexLaunchWindow & Pick<RexLaunchReceipt, 'cliVersion'>
    ) => void,
    /** Differs for every attempt, so that Rex never answers with an old one. */
    idempotencyKey: string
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

const hold = (message: string) =>
  Trails.Result.err(new Trails.ConflictError(message));

const targetFor = (request: ManagedLaunchRequest): ManagedLaunchTarget => ({
  canonicalConversationId: request.canonicalConversationId,
  cwd: request.cwd,
  generation: request.expectedGeneration + 1,
  hostId: request.hostId,
  nativeSessionId: request.nativeSessionId,
  ...(request.placement !== undefined && request.placement !== 'window'
    ? { placement: request.placement }
    : {}),
  profileKey: request.profileKey,
  provider: request.provider,
  workspace: {
    hostId: request.workspace.hostId,
    instanceId: request.workspace.instanceId,
    server: request.workspace.server,
    sessionId: request.workspace.sessionId,
    sessionLabel: request.workspace.sessionLabel,
    starterBlockId: request.workspace.starterBlockId,
    starterWindowId: request.workspace.starterWindowId,
  },
});

const validReceipt = (receipt: RexLaunchReceipt): boolean =>
  receipt.blockId.startsWith('block:') &&
  (receipt.windowId === null || receipt.windowId.startsWith('window:')) &&
  (receipt.layerId === undefined ||
    receipt.layerId === null ||
    receipt.layerId.startsWith('layer:')) &&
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

const launchIntentSchema = z.looseObject({
  target: z.looseObject({ workspace: z.record(z.string(), z.unknown()) }),
});

/**
 * The starter window can open or change after a launch, so it does not
 * distinguish one launch request from another.
 */
const comparableIntent = (raw: string): string => {
  const normalized = normalizeLegacyStationIntentJson(raw);
  const parsed = launchIntentSchema.safeParse(JSON.parse(normalized));
  if (!parsed.success) {
    return normalized;
  }
  const { target, ...intent } = parsed.data;
  const {
    starterBlockId: _block,
    starterWindowId: _window,
    ...workspace
  } = target.workspace;
  return JSON.stringify({ ...intent, target: { ...target, workspace } });
};

const replayLaunch = (
  existing: LaunchRow,
  intent: string,
  binding: RuntimeBinding | null,
  target: ManagedLaunchTarget,
  client: ManagedLaunchClient
): Trails.Result<ManagedLaunchReceipt, Trails.TrailsError> => {
  if (
    comparableIntent(existing.intent) !== comparableIntent(intent) ||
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
    if (identity.isConversationArchived(request.canonicalConversationId)) {
      return Trails.Result.err(
        new Trails.ConflictError(
          'Agent is archived; unarchive it before launching it again'
        )
      );
    }
    const binding = identity.currentBinding(request.canonicalConversationId);
    if (binding.isErr()) {
      return binding;
    }
    if ((binding.value?.generation ?? 0) !== request.expectedGeneration) {
      return hold('Stale launch binding generation');
    }
    const claim = database.run(
      `INSERT INTO managed_rex_launches (host_id, idempotency_key, conversation_id, generation, intent)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [
        request.hostId,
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

/** Binds the agent to a verified process, together with all that depends on it. */
export const finalizeLaunch = (
  identity: IdentityStore,
  request: ManagedLaunchRequest,
  target: ManagedLaunchTarget,
  runtime: RexLaunchReceipt
): Trails.Result<ManagedLaunchReceipt, Trails.TrailsError> => {
  const database = identity.databaseConnection();
  return transactionResult(database, () => {
    // A forced archive can land while Rex creates the block. An archived
    // agent is never bound by a launch, so keep the receipt and hold.
    if (identity.isConversationArchived(request.canonicalConversationId)) {
      return hold(
        'The agent was archived during the launch. The launch is held for reconciliation; unarchive the agent before launching it again'
      );
    }
    const authorization = authorizeAgent(identity, {
      ...request,
      [managedLaunchReservation]: {
        generation: target.generation,
        hostId: request.hostId,
        idempotencyKey: request.idempotencyKey,
      },
      ...(runtime.cliVersion === undefined
        ? {}
        : { launchedCliVersion: runtime.cliVersion }),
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
       WHERE host_id = ? AND idempotency_key = ? AND state = 'pending' AND receipt = ?`,
      [request.hostId, request.idempotencyKey, JSON.stringify(runtime)]
    );
    if (finalized.changes !== 1) {
      return hold('The launch changed before its authorization was finalized');
    }
    if (request.workerLaunchToken !== undefined) {
      moveLaunchToken(database, {
        canonicalConversationId: request.canonicalConversationId,
        generation: target.generation,
        launchToken: request.workerLaunchToken,
      });
    }
    if (request.restart === true) {
      handOffUnsentRequests(database, {
        conversationId: request.canonicalConversationId,
        fromGeneration: request.expectedGeneration,
        toGeneration: target.generation,
      });
    }
    return Trails.Result.ok({ ...target, created: true, runtime });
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
        'SELECT conversation_id AS conversationId FROM native_keys WHERE host_id = ? AND provider = ? AND profile_key = ? AND native_conversation_id = ?'
      )
      .get(
        request.hostId,
        request.provider,
        request.profileKey,
        request.nativeSessionId
      );
    if (
      key?.conversationId !== request.canonicalConversationId ||
      request.workspace.hostId !== request.hostId
    ) {
      return hold(
        'The native identity and workspace must belong to this conversation and host'
      );
    }
    const owned = database
      .query<{ sessionId: string }, [string, string, string, string, string]>(
        `SELECT session_id AS sessionId FROM managed_rex_workspaces
       WHERE host_id = ? AND server = ? AND instance_id = ? AND session_id = ? AND session_label = ?`
      )
      .get(
        request.hostId,
        request.workspace.server,
        request.workspace.instanceId,
        request.workspace.sessionId,
        request.workspace.sessionLabel
      );
    if (owned === null) {
      return hold('The workspace has no matching durable ownership record');
    }
    migrateManagedLaunches(database);
    const target = targetFor(request);
    const intent = JSON.stringify({
      operatorReference: validation.value,
      target,
    });
    const existing = database
      .query<LaunchRow, [string, string]>(
        'SELECT intent, receipt, state FROM managed_rex_launches WHERE host_id = ? AND idempotency_key = ?'
      )
      .get(request.hostId, request.idempotencyKey);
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
        'UPDATE managed_rex_launches SET receipt = ? WHERE host_id = ? AND idempotency_key = ?',
        [JSON.stringify(receipt), request.hostId, request.idempotencyKey]
      );
    };
    const runtime = client.launch(target, saveReceipt, request.idempotencyKey);
    if (runtime === null) {
      database.run(
        'DELETE FROM managed_rex_launches WHERE host_id = ? AND idempotency_key = ? AND state = ? AND receipt IS NULL',
        [request.hostId, request.idempotencyKey, 'pending']
      );
      return hold(
        request.placement === 'float'
          ? 'Rex refused the launch before creating a resource. A floating launch needs an open window in the workspace; open the Dispatch tab or choose another placement'
          : 'Rex refused the launch before creating a resource'
      );
    }
    // Retain returned ownership even when subsequent verification cannot finish.
    saveReceipt(runtime);
    if (!validReceipt(runtime) || !client.verify(target, runtime)) {
      return hold(
        'The launch receipt could not be verified and is held for reconciliation'
      );
    }
    return finalizeLaunch(identity, request, target, runtime);
  } catch (error) {
    return Trails.Result.err(
      internalError(
        'Managed launch did not complete. Inspect the durable launch intent before retrying',
        error
      )
    );
  }
};
