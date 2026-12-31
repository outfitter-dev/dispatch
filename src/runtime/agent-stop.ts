import type { Database } from 'bun:sqlite';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';

import { normalizeOperatorReference } from '../admin/validation.js';
import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import type {
  Provider,
  ProviderArchiveState,
} from '../store/identity/types.js';
import { ObservationStore } from '../store/observations/store.js';
import { archiveConversation } from './conversation-archive.js';
import type { ConversationArchiver } from './conversation-archive.js';
import { ensureManagedReconciliations } from './managed-reconcile.js';
import { listChildrenToTeardown } from './worker-ownership.js';

export const DEFAULT_GRACEFUL_STOP_TIMEOUT_MS = 5000;

/** How long an exit that Rex did not confirm may still show its effect. */
const UNCONFIRMED_EXIT_GRACE_MS = 1000;

/** Marks a session that was stopped only to be resumed on another CLI version. */
export const RESTART_TOMBSTONE_REASON = 'restart';

/** How many times Rex may refuse the exit of one arm before it is given up. */
const ARMED_EXIT_REFUSAL_LIMIT = 5;

export const migrateAgentStopTables = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS managed_teardown_arms (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
      host_id TEXT NOT NULL REFERENCES hosts(id),
      operator_reference TEXT NOT NULL,
      expected_instance_id TEXT NOT NULL,
      expected_session_id TEXT NOT NULL,
      expected_block_id TEXT NOT NULL,
      expected_process_pid INTEGER NOT NULL CHECK(expected_process_pid > 0),
      expected_process_generation TEXT NOT NULL,
      graceful_timeout_ms INTEGER NOT NULL CHECK(graceful_timeout_ms > 0),
      armed_at TEXT NOT NULL,
      triggered_at TEXT,
      state TEXT NOT NULL CHECK(state IN ('armed', 'executed', 'cancelled'))
    ) STRICT
  `);
  database.run(`
    CREATE TABLE IF NOT EXISTS managed_session_tombstones (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
      host_id TEXT NOT NULL REFERENCES hosts(id),
      provider TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      binding_generation INTEGER NOT NULL DEFAULT 0 CHECK(binding_generation >= 0),
      block_id TEXT,
      reason TEXT NOT NULL,
      tombstoned_at TEXT NOT NULL
    ) STRICT
  `);
  const armColumns = database
    .query<{ name: string }, []>('PRAGMA table_info(managed_teardown_arms)')
    .all();
  if (!armColumns.some((column) => column.name === 'archive_on_stop')) {
    database.run(
      'ALTER TABLE managed_teardown_arms ADD COLUMN archive_on_stop INTEGER NOT NULL DEFAULT 0 CHECK(archive_on_stop IN (0, 1))'
    );
  }
  if (!armColumns.some((column) => column.name === 'exit_refusals')) {
    database.run(
      'ALTER TABLE managed_teardown_arms ADD COLUMN exit_refusals INTEGER NOT NULL DEFAULT 0 CHECK(exit_refusals >= 0)'
    );
  }
  if (!armColumns.some((column) => column.name === 'refusal_reported_at')) {
    database.run(
      'ALTER TABLE managed_teardown_arms ADD COLUMN refusal_reported_at TEXT'
    );
  }
  database.run(`
    CREATE INDEX IF NOT EXISTS managed_session_tombstones_native
      ON managed_session_tombstones(provider, native_session_id)
  `);
};

export type LiveProcessProbeStatus = 'absent' | 'inconclusive' | 'present';

export type LiveProcessSnapshot = Readonly<{
  blockId: string;
  found: boolean;
  instanceId: string;
  processExited: boolean;
  processGeneration: string | null;
  processPid: number | null;
  sessionId: string | null;
  status?: LiveProcessProbeStatus;
}>;

export type AgentStopClient = Readonly<{
  forceCloseBlock: (input: {
    blockId: string;
    expectedInstanceId: string;
    sessionId: string;
  }) => boolean;
  inspectTarget: (input: {
    blockId: string;
    expectedInstanceId: string;
  }) => LiveProcessSnapshot | null;
  /**
   * Finishes every read an exit needs before it is sent, such as asking Rex
   * what it supports. It sends nothing; a throw means the exit cannot be sent.
   */
  prepareGracefulExit?: () => void;
  /**
   * `refused` is set only when Rex answered that it did not take the first
   * input of the exit, so nothing was typed and sending again is safe. A
   * command that did not answer, or an Enter that failed after the text went
   * in, is not a refusal.
   */
  sendGracefulExit: (input: {
    blockId: string;
    expectedInstanceId: string;
    sessionId: string;
  }) => {
    method: 'send_and_enter' | 'send_submit';
    refused?: boolean;
    sent: boolean;
  };
}>;

export type StopAgentRequest = Readonly<{
  archive?: boolean;
  armAtTurnEnd?: boolean;
  confirm: boolean;
  conversationId: string;
  expectedBlockId: string;
  expectedInstanceId: string;
  expectedProcessGeneration: string;
  expectedProcessPid: number;
  expectedSessionId: string;
  force?: boolean;
  gracefulTimeoutMs?: number;
  operatorReference: string;
  hostId: string;
  /**
   * The same conversation is resumed right after this stop. The caller has
   * already checked the turn boundary, unresolved inbox items stay for the next
   * generation, and child agents keep running.
   */
  restart?: boolean;
}>;

export type ChildTeardownOutcome = Readonly<{
  action: 'already_absent' | 'failed' | 'stopped';
  childConversationId: string;
  reason?: string;
}>;

export type StopAgentReceipt = Readonly<{
  action: 'armed' | 'forced' | 'graceful';
  /** Why the requested archive did not happen; null otherwise. */
  archiveError: string | null;
  /** Whether the conversation is archived in Dispatch after this stop. */
  archived: boolean;
  armed: boolean;
  blockId: string;
  childrenStopped: readonly ChildTeardownOutcome[];
  confirmedAbsent: boolean;
  conversationId: string;
  exitMethod: 'force_close' | 'none' | 'send_and_enter' | 'send_submit';
  historyPreserved: true;
  /** The provider-native archive outcome when an archive was requested. */
  providerArchive: ProviderArchiveState | null;
  sessionId: string;
  tombstoned: boolean;
}>;

export type SessionTombstoneRecord = Readonly<{
  bindingGeneration: number;
  blockId: string | null;
  conversationId: string;
  nativeSessionId: string;
  provider: Provider;
  reason: string;
  hostId: string;
  tombstonedAt: string;
}>;

export type TeardownArmRecord = Readonly<{
  archiveOnStop: boolean;
  armedAt: string;
  conversationId: string;
  /** How often Rex refused the exit of this arm. */
  exitRefusals: number;
  expectedBlockId: string;
  expectedInstanceId: string;
  expectedProcessGeneration: string;
  expectedProcessPid: number;
  expectedSessionId: string;
  gracefulTimeoutMs: number;
  operatorReference: string;
  state: 'armed' | 'cancelled' | 'executed';
  hostId: string;
  triggeredAt: string | null;
}>;

interface ArmRow {
  archive_on_stop: number;
  armed_at: string;
  conversation_id: string;
  exit_refusals: number;
  expected_block_id: string;
  expected_instance_id: string;
  expected_process_generation: string;
  expected_process_pid: number;
  expected_session_id: string;
  graceful_timeout_ms: number;
  operator_reference: string;
  state: 'armed' | 'cancelled' | 'executed';
  host_id: string;
  triggered_at: string | null;
}

interface TombstoneRow {
  binding_generation: number;
  block_id: string | null;
  conversation_id: string;
  native_session_id: string;
  provider: Provider;
  reason: string;
  host_id: string;
  tombstoned_at: string;
}

const toArmRecord = (row: ArmRow): TeardownArmRecord => ({
  archiveOnStop: row.archive_on_stop === 1,
  armedAt: row.armed_at,
  conversationId: row.conversation_id,
  exitRefusals: row.exit_refusals,
  expectedBlockId: row.expected_block_id,
  expectedInstanceId: row.expected_instance_id,
  expectedProcessGeneration: row.expected_process_generation,
  expectedProcessPid: row.expected_process_pid,
  expectedSessionId: row.expected_session_id,
  gracefulTimeoutMs: row.graceful_timeout_ms,
  hostId: row.host_id,
  operatorReference: row.operator_reference,
  state: row.state,
  triggeredAt: row.triggered_at,
});

const toTombstoneRecord = (row: TombstoneRow): SessionTombstoneRecord => ({
  bindingGeneration: row.binding_generation,
  blockId: row.block_id,
  conversationId: row.conversation_id,
  hostId: row.host_id,
  nativeSessionId: row.native_session_id,
  provider: row.provider,
  reason: row.reason,
  tombstonedAt: row.tombstoned_at,
});

export const getArmedTeardown = (
  identity: IdentityStore,
  conversationId: string
): TeardownArmRecord | null => {
  const database = identity.databaseConnection();
  migrateAgentStopTables(database);
  const row = database
    .query<ArmRow, [string]>(
      `SELECT * FROM managed_teardown_arms
       WHERE conversation_id = ? AND state = 'armed'`
    )
    .get(conversationId);
  return row === null ? null : toArmRecord(row);
};

/**
 * Armed teardowns on one host whose graceful exit has not been sent yet,
 * oldest first. Once the exit was handed to Rex, `triggered_at` is set and the
 * arm is left to the operator: no timer and no later turn end sends it again.
 * Only a refusal by Rex clears it, up to `ARMED_EXIT_REFUSAL_LIMIT` times.
 */
export const listUnsentArmedTeardowns = (
  identity: IdentityStore,
  hostId: string
): TeardownArmRecord[] => {
  const database = identity.databaseConnection();
  migrateAgentStopTables(database);
  return database
    .query<ArmRow, [string]>(
      `SELECT * FROM managed_teardown_arms
       WHERE host_id = ? AND state = 'armed' AND triggered_at IS NULL
       ORDER BY armed_at, conversation_id`
    )
    .all(hostId)
    .map(toArmRecord);
};

/**
 * Records that the exit of this arm is about to be handed to Rex. Only one
 * caller gets `true` for an arm, in this process or another, and only that
 * caller may send: a crash or an unconfirmed exit must not lead to a second
 * exit typed into the same pane.
 */
const claimArmedExitSend = (
  identity: IdentityStore,
  arm: TeardownArmRecord,
  claimedAt: string
): boolean =>
  identity.databaseConnection().run(
    `UPDATE managed_teardown_arms SET triggered_at = ?
     WHERE conversation_id = ? AND state = 'armed' AND triggered_at IS NULL
       AND armed_at = ? AND expected_block_id = ? AND expected_instance_id = ?`,
    [
      claimedAt,
      arm.conversationId,
      arm.armedAt,
      arm.expectedBlockId,
      arm.expectedInstanceId,
    ]
  ).changes === 1;

/**
 * Counts a refusal by Rex and gives the claim back, so a later turn end or
 * retry can send. The last allowed refusal keeps the claim: the arm is given
 * up. A crash or a failed write before this leaves the claim in place, which
 * counts as sent. Does nothing when the arm was replaced in the meantime.
 */
const recordArmedExitRefusal = (
  identity: IdentityStore,
  arm: TeardownArmRecord,
  claimedAt: string
): void => {
  identity.databaseConnection().run(
    `UPDATE managed_teardown_arms
     SET exit_refusals = exit_refusals + 1,
         triggered_at = CASE WHEN exit_refusals + 1 >= ? THEN triggered_at END
     WHERE conversation_id = ? AND state = 'armed' AND armed_at = ?
       AND triggered_at = ?`,
    [ARMED_EXIT_REFUSAL_LIMIT, arm.conversationId, arm.armedAt, claimedAt]
  );
};

/** Arms on one host that were given up after refusals and not reported yet. */
export const listUnreportedRefusedArms = (
  identity: IdentityStore,
  hostId: string
): TeardownArmRecord[] => {
  const database = identity.databaseConnection();
  migrateAgentStopTables(database);
  return database
    .query<ArmRow, [string, number]>(
      `SELECT * FROM managed_teardown_arms
       WHERE host_id = ? AND state = 'armed' AND exit_refusals >= ?
         AND refusal_reported_at IS NULL
       ORDER BY armed_at, conversation_id`
    )
    .all(hostId, ARMED_EXIT_REFUSAL_LIMIT)
    .map(toArmRecord);
};

/** Records that a given-up arm was reported. False when it already was. */
export const claimRefusedArmReport = (
  identity: IdentityStore,
  arm: TeardownArmRecord
): boolean =>
  identity.databaseConnection().run(
    `UPDATE managed_teardown_arms SET refusal_reported_at = ?
     WHERE conversation_id = ? AND state = 'armed' AND armed_at = ?
       AND refusal_reported_at IS NULL`,
    [new Date().toISOString(), arm.conversationId, arm.armedAt]
  ).changes === 1;

const exitNotSentAgain = (arm: TeardownArmRecord): Trails.ConflictError =>
  new Trails.ConflictError(
    arm.exitRefusals >= ARMED_EXIT_REFUSAL_LIMIT
      ? `Rex refused the armed exit for ${arm.conversationId} ${arm.exitRefusals} times, so it is not sent again automatically; stop the agent again, with force: true if Rex still refuses`
      : `The armed exit for ${arm.conversationId} was already sent and is not confirmed, so it is not sent again automatically; stop the agent again, with force: true if it does not exit`
  );

export const checkSessionTombstone = (
  identity: IdentityStore,
  provider: string,
  nativeSessionId: string
): SessionTombstoneRecord | null => {
  const database = identity.databaseConnection();
  migrateAgentStopTables(database);
  const row = database
    .query<TombstoneRow, [string, string]>(
      `SELECT * FROM managed_session_tombstones
       WHERE provider = ? AND native_session_id = ?
       ORDER BY tombstoned_at DESC
       LIMIT 1`
    )
    .get(provider, nativeSessionId);
  return row === null ? null : toTombstoneRecord(row);
};

/**
 * Evaluates whether a `UserPromptSubmit` hook targets a retired/parked pane.
 * Fenced to the retired runtime incarnation (`blockId` + `bindingGeneration`)
 * so an exact-ID resumed worker in a new pane is allowed while the old stale
 * pane remains refused.
 */
export const evaluateUserPromptTombstone = (
  identity: IdentityStore,
  input: Readonly<{
    hookEventName: string;
    nativeSessionId: string;
    provider: string;
    rexBlockId?: string | null;
  }>
):
  | Readonly<{ allowed: true }>
  | Readonly<{
      allowed: false;
      hookOutput: Readonly<{ continue: false; stopReason: string }>;
      tombstone: SessionTombstoneRecord;
    }> => {
  if (input.hookEventName !== 'UserPromptSubmit') {
    return { allowed: true };
  }
  const tombstone = checkSessionTombstone(
    identity,
    input.provider,
    input.nativeSessionId
  );
  if (tombstone === null) {
    return { allowed: true };
  }
  const refuse = (): Readonly<{
    allowed: false;
    hookOutput: Readonly<{ continue: false; stopReason: string }>;
    tombstone: SessionTombstoneRecord;
  }> => ({
    allowed: false,
    hookOutput: {
      continue: false,
      stopReason: `Dispatch session ${tombstone.conversationId} is parked/retired (${tombstone.reason}); resume or start a fresh worker instead of typing in this stale pane.`,
    },
    tombstone,
  });

  // Always refuse input coming directly from the retired Rex pane.
  if (
    input.rexBlockId &&
    tombstone.blockId !== null &&
    input.rexBlockId === tombstone.blockId
  ) {
    return refuse();
  }

  // If a newer active runtime binding exists (resumed in a new incarnation),
  // allow prompts on the resumed runtime.
  const binding = identity.currentBinding(tombstone.conversationId);
  if (
    binding.isOk() &&
    binding.value !== null &&
    binding.value.endedAt === null &&
    binding.value.generation > tombstone.bindingGeneration &&
    (!input.rexBlockId ||
      binding.value.rexBlockId === null ||
      binding.value.rexBlockId === input.rexBlockId)
  ) {
    return { allowed: true };
  }

  return refuse();
};

export const countUnresolvedInboxItems = (
  database: Database,
  conversationId: string
): number => {
  const table = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inbox_messages'"
    )
    .get();
  if (table === null) {
    return 0;
  }
  const row = database
    .query<{ count: number }, [string]>(
      `SELECT count(*) AS count
       FROM inbox_messages m
       WHERE m.recipient_actor_id = ?
         AND m.activation = 'request_delivery'
         AND NOT EXISTS (
           SELECT 1 FROM inbox_message_facts f
           WHERE f.message_id = m.id AND f.fact_type IN ('ack', 'reply')
         )`
    )
    .get(conversationId);
  return row?.count ?? 0;
};

type BoundaryCheck =
  | Readonly<{ safe: true }>
  | Readonly<{ reason: string; safe: false }>;

/**
 * Requires affirmative, fresh safe-boundary evidence whenever observation
 * history exists for a conversation. Stale, degraded, working, blocked, or
 * unknown projections hold graceful teardown (or arm if requested).
 */
const checkConversationSafeBoundary = (
  observations: ObservationStore,
  conversationId: string
): BoundaryCheck => {
  const proj = observations.getProjection(conversationId);
  if (proj.isErr()) {
    // No observations recorded yet (e.g., idle worker registered directly).
    if (proj.error instanceof Trails.NotFoundError) {
      return { safe: true };
    }
    return { reason: 'observation_unavailable', safe: false };
  }
  const { value } = proj;
  if (value.health === 'degraded' || value.freshness.stale) {
    return { reason: 'stale_or_degraded_observation', safe: false };
  }
  if (
    value.completion.state === 'idle' ||
    value.completion.state === 'done' ||
    value.completion.state === 'exited' ||
    (value.activity.state === 'boundary' &&
      value.completion.state !== 'blocked')
  ) {
    return { safe: true };
  }
  return { reason: `unsafe_state:${value.completion.state}`, safe: false };
};

/** Whether the conversation is at a turn boundary where an armed teardown may run. */
export const isAtTeardownBoundary = (
  observations: ObservationStore,
  conversationId: string
): boolean => checkConversationSafeBoundary(observations, conversationId).safe;

export const isConfirmedAbsentOrExited = (
  snap: LiveProcessSnapshot | null,
  expectedInstanceId: string
): boolean => {
  if (snap === null || snap.instanceId !== expectedInstanceId) {
    return false;
  }
  const status: LiveProcessProbeStatus =
    snap.status ?? (snap.found ? 'present' : 'absent');
  if (status === 'inconclusive') {
    return false;
  }
  if (status === 'absent' && !snap.found) {
    return true;
  }
  return status === 'present' && snap.processExited;
};

const waitForConfirmedAbsence = async (
  client: AgentStopClient,
  input: {
    blockId: string;
    expectedInstanceId: string;
    timeoutMs: number;
  }
): Promise<boolean> => {
  const deadline = Date.now() + input.timeoutMs;
  while (Date.now() < deadline) {
    const snap = client.inspectTarget({
      blockId: input.blockId,
      expectedInstanceId: input.expectedInstanceId,
    });
    if (isConfirmedAbsentOrExited(snap, input.expectedInstanceId)) {
      return true;
    }
    await setTimeout(75);
  }
  const finalSnap = client.inspectTarget({
    blockId: input.blockId,
    expectedInstanceId: input.expectedInstanceId,
  });
  return isConfirmedAbsentOrExited(finalSnap, input.expectedInstanceId);
};

export const recordTombstoneAndCloseBinding = (
  identity: IdentityStore,
  input: {
    bindingGeneration: number;
    blockId: string;
    conversationId: string;
    nativeSessionId: string;
    provider: Provider;
    reason: string;
    hostId: string;
  }
): void => {
  const database = identity.databaseConnection();
  migrateAgentStopTables(database);
  const now = new Date().toISOString();
  database
    .transaction(() => {
      database.run(
        `INSERT INTO managed_session_tombstones(
           conversation_id, host_id, provider, native_session_id,
           binding_generation, block_id, reason, tombstoned_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           binding_generation = excluded.binding_generation,
           block_id = excluded.block_id,
           reason = excluded.reason,
           tombstoned_at = excluded.tombstoned_at`,
        [
          input.conversationId,
          input.hostId,
          input.provider,
          input.nativeSessionId,
          input.bindingGeneration,
          input.blockId,
          input.reason,
          now,
        ]
      );
      database.run(
        `UPDATE runtime_bindings
         SET ended_at = ?
         WHERE conversation_id = ? AND generation = ? AND ended_at IS NULL`,
        [now, input.conversationId, input.bindingGeneration]
      );
      const launchesTable = database
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_launches'"
        )
        .get();
      if (launchesTable !== null) {
        // The exact stop probe already confirmed this block absent or exited.
        // Persist that closure with the launch before closing it: reconciliation
        // skips closed launches, and a later restart replaces the tombstone.
        ensureManagedReconciliations(database);
        database.run(
          `INSERT INTO managed_rex_reconciliations(host_id,idempotency_key,evidence)
           SELECT host_id,idempotency_key,json_object(
             'conversationId',conversation_id,'generation',generation,
             'idempotencyKey',idempotency_key,'state','missing',
             'lifecycleClosed',json('true'),'exitVerified',json('false'),'exitCode',NULL
           ) FROM managed_rex_launches
           WHERE host_id=? AND conversation_id=? AND generation=? AND state<>'closed'
             AND json_valid(receipt) AND json_extract(receipt,'$.blockId')=?
           ON CONFLICT(host_id,idempotency_key) DO UPDATE SET evidence=excluded.evidence`,
          [
            input.hostId,
            input.conversationId,
            input.bindingGeneration,
            input.blockId,
          ]
        );
        database.run(
          `UPDATE managed_rex_launches
           SET state = 'closed'
           WHERE conversation_id = ? AND generation = ? AND state <> 'closed'`,
          [input.conversationId, input.bindingGeneration]
        );
      }
      database.run(
        `UPDATE managed_teardown_arms
         SET state = 'executed', triggered_at = ?
         WHERE conversation_id = ? AND state = 'armed'`,
        [now, input.conversationId]
      );
    })
    .immediate();
};

const checkChildrenGracefulSafety = (
  identity: IdentityStore,
  observations: ObservationStore,
  parentConversationId: string
): BoundaryCheck => {
  const database = identity.databaseConnection();
  const children = listChildrenToTeardown(identity, parentConversationId);
  for (const child of children) {
    const binding = identity.currentBinding(child.childConversationId);
    if (
      binding.isErr() ||
      binding.value === null ||
      binding.value.endedAt !== null
    ) {
      continue;
    }
    const unresolved = countUnresolvedInboxItems(
      database,
      child.childConversationId
    );
    if (unresolved > 0) {
      return {
        reason: `child:${child.childConversationId}:unresolved_inbox(${unresolved})`,
        safe: false,
      };
    }
    const boundary = checkConversationSafeBoundary(
      observations,
      child.childConversationId
    );
    if (!boundary.safe) {
      return {
        reason: `child:${child.childConversationId}:${boundary.reason}`,
        safe: false,
      };
    }
  }
  return { safe: true };
};

const teardownNonOutlivingChildren = async (
  identity: IdentityStore,
  parentConversationId: string,
  expectedInstanceId: string,
  client: AgentStopClient,
  force: boolean
): Promise<ChildTeardownOutcome[]> => {
  const children = listChildrenToTeardown(identity, parentConversationId);
  const outcomes: ChildTeardownOutcome[] = [];
  for (const child of children) {
    const binding = identity.currentBinding(child.childConversationId);
    if (
      binding.isErr() ||
      binding.value === null ||
      binding.value.endedAt !== null ||
      binding.value.rexBlockId === null
    ) {
      outcomes.push({
        action: 'already_absent',
        childConversationId: child.childConversationId,
      });
      continue;
    }
    const blockId = binding.value.rexBlockId;
    const childInstanceId = binding.value.rexInstanceId ?? expectedInstanceId;
    if (childInstanceId !== expectedInstanceId) {
      outcomes.push({
        action: 'failed',
        childConversationId: child.childConversationId,
        reason: 'child_on_different_rex_instance',
      });
      continue;
    }
    const snap = client.inspectTarget({
      blockId,
      expectedInstanceId: childInstanceId,
    });
    if (snap === null || snap.status === 'inconclusive') {
      outcomes.push({
        action: 'failed',
        childConversationId: child.childConversationId,
        reason: 'inconclusive_probe',
      });
      continue;
    }
    if (isConfirmedAbsentOrExited(snap, childInstanceId)) {
      recordTombstoneAndCloseBinding(identity, {
        bindingGeneration: binding.value.generation,
        blockId,
        conversationId: child.childConversationId,
        hostId: child.hostId,
        nativeSessionId: binding.value.nativeConversationId,
        provider: binding.value.provider,
        reason: 'parent_teardown',
      });
      outcomes.push({
        action: 'already_absent',
        childConversationId: child.childConversationId,
      });
      continue;
    }
    if (snap.sessionId === null) {
      outcomes.push({
        action: 'failed',
        childConversationId: child.childConversationId,
        reason: 'missing_child_session_id',
      });
      continue;
    }
    const triggered = force
      ? client.forceCloseBlock({
          blockId,
          expectedInstanceId: childInstanceId,
          sessionId: snap.sessionId,
        })
      : client.sendGracefulExit({
          blockId,
          expectedInstanceId: childInstanceId,
          sessionId: snap.sessionId,
        }).sent;
    const absent = triggered
      ? await waitForConfirmedAbsence(client, {
          blockId,
          expectedInstanceId: childInstanceId,
          timeoutMs: 2000,
        })
      : false;
    if (absent) {
      recordTombstoneAndCloseBinding(identity, {
        bindingGeneration: binding.value.generation,
        blockId,
        conversationId: child.childConversationId,
        hostId: child.hostId,
        nativeSessionId: binding.value.nativeConversationId,
        provider: binding.value.provider,
        reason: force ? 'parent_forced_teardown' : 'parent_graceful_teardown',
      });
      outcomes.push({
        action: 'stopped',
        childConversationId: child.childConversationId,
      });
    } else {
      outcomes.push({
        action: 'failed',
        childConversationId: child.childConversationId,
        reason: 'child_block_still_present',
      });
    }
  }
  return outcomes;
};

const verifyExactBindingAndLiveProcess = (
  identity: IdentityStore,
  request: StopAgentRequest,
  client: AgentStopClient
): Trails.Result<
  {
    bindingGeneration: number;
    liveSessionId: string;
    nativeSessionId: string;
    provider: Provider;
  },
  Trails.TrailsError
> => {
  const conv = identity.getConversation(request.conversationId);
  if (conv.isErr()) {
    return conv;
  }
  if (conv.value.hostId !== request.hostId) {
    return Trails.Result.err(
      new Trails.ConflictError('Conversation does not belong to this host')
    );
  }
  const binding = identity.currentBinding(request.conversationId);
  if (binding.isErr()) {
    return binding;
  }
  if (binding.value === null || binding.value.endedAt !== null) {
    return Trails.Result.err(
      new Trails.NotFoundError('Conversation has no active runtime binding')
    );
  }
  if (binding.value.authority !== 'manage') {
    return Trails.Result.err(
      new Trails.ConflictError(
        'Cannot stop an observe-only conversation without manage authority'
      )
    );
  }
  if (
    binding.value.rexInstanceId !== request.expectedInstanceId ||
    binding.value.rexBlockId !== request.expectedBlockId
  ) {
    return Trails.Result.err(
      new Trails.ConflictError(
        'Active runtime binding does not match expected Rex instance or block ID'
      )
    );
  }
  const live = client.inspectTarget({
    blockId: request.expectedBlockId,
    expectedInstanceId: request.expectedInstanceId,
  });
  if (live === null || live.status === 'inconclusive') {
    return Trails.Result.err(
      new Trails.ConflictError(
        `Could not conclusively verify live Rex block ${request.expectedBlockId} on instance ${request.expectedInstanceId}`
      )
    );
  }
  if (!live.found || live.sessionId === null) {
    return Trails.Result.err(
      new Trails.NotFoundError(
        `Live Rex block ${request.expectedBlockId} was not found on instance ${request.expectedInstanceId}`
      )
    );
  }
  if (live.instanceId !== request.expectedInstanceId) {
    return Trails.Result.err(
      new Trails.ConflictError('Rex server instance ID mismatch')
    );
  }
  if (
    live.processPid !== request.expectedProcessPid ||
    live.processGeneration !== request.expectedProcessGeneration
  ) {
    return Trails.Result.err(
      new Trails.ConflictError(
        `Live process identity mismatch (expected pid=${request.expectedProcessPid} gen=${request.expectedProcessGeneration}, observed pid=${String(live.processPid)} gen=${String(live.processGeneration)})`
      )
    );
  }
  return Trails.Result.ok({
    bindingGeneration: binding.value.generation,
    liveSessionId: live.sessionId,
    nativeSessionId: binding.value.nativeConversationId,
    provider: conv.value.provider,
  });
};

const persistTeardownArm = (
  database: Database,
  request: StopAgentRequest,
  operatorReference: string,
  timeoutMs: number
): void => {
  migrateAgentStopTables(database);
  const now = new Date().toISOString();
  database.run(
    `INSERT INTO managed_teardown_arms(
       conversation_id, host_id, operator_reference, expected_instance_id,
       expected_session_id, expected_block_id, expected_process_pid,
       expected_process_generation, graceful_timeout_ms, armed_at,
       triggered_at, state, archive_on_stop
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'armed', ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       operator_reference = excluded.operator_reference,
       expected_instance_id = excluded.expected_instance_id,
       expected_session_id = excluded.expected_session_id,
       expected_block_id = excluded.expected_block_id,
       expected_process_pid = excluded.expected_process_pid,
       expected_process_generation = excluded.expected_process_generation,
       graceful_timeout_ms = excluded.graceful_timeout_ms,
       armed_at = excluded.armed_at,
       triggered_at = NULL,
       exit_refusals = 0,
       refusal_reported_at = NULL,
       state = 'armed',
       archive_on_stop = excluded.archive_on_stop`,
    [
      request.conversationId,
      request.hostId,
      operatorReference,
      request.expectedInstanceId,
      request.expectedSessionId,
      request.expectedBlockId,
      request.expectedProcessPid,
      request.expectedProcessGeneration,
      timeoutMs,
      now,
      request.archive === true ? 1 : 0,
    ]
  );
};

/** A throw from the preparation leaves nothing sent. */
const prepareAndSendGracefulExit = (
  client: AgentStopClient,
  target: Parameters<AgentStopClient['sendGracefulExit']>[0]
): ReturnType<AgentStopClient['sendGracefulExit']> => {
  client.prepareGracefulExit?.();
  return client.sendGracefulExit(target);
};

/** Types `/exit` into the pane, or explains why that did not reach it. */
const sendExit = async (
  client: AgentStopClient,
  request: StopAgentRequest,
  sessionId: string,
  timeoutMs: number
): Promise<
  Trails.Result<StopAgentReceipt['exitMethod'], Trails.TrailsError>
> => {
  const target = {
    blockId: request.expectedBlockId,
    expectedInstanceId: request.expectedInstanceId,
  };
  const { method, sent } = prepareAndSendGracefulExit(client, {
    ...target,
    sessionId,
  });
  // A fast exit can close the block before Rex confirms what it typed.
  const exited =
    sent ||
    (await waitForConfirmedAbsence(client, {
      ...target,
      timeoutMs: Math.min(timeoutMs, UNCONFIRMED_EXIT_GRACE_MS),
    }));
  return exited
    ? Trails.Result.ok(method)
    : Trails.Result.err(
        new Trails.ConflictError(
          `Failed to deliver graceful /exit to Rex block ${request.expectedBlockId}`
        )
      );
};

type StopArchiveFields = Pick<
  StopAgentReceipt,
  'archiveError' | 'archived' | 'providerArchive'
>;

/**
 * Archives a conversation after its stop has been recorded. The stop already
 * happened, so a failed or unavailable archive is reported in the receipt and
 * never undoes it; a `pending` or `failed` provider outcome stays stored for a
 * later archive or reconcile to retry.
 */
const archiveAfterStop = async (
  identity: IdentityStore,
  archiver: ConversationArchiver | undefined,
  request: StopAgentRequest,
  force: boolean
): Promise<StopArchiveFields> => {
  const { conversationId } = request;
  if (request.archive !== true) {
    return {
      archiveError: null,
      archived: identity.isConversationArchived(conversationId),
      providerArchive: null,
    };
  }
  if (archiver === undefined) {
    return {
      archiveError: 'Archiving is not available to this stop',
      archived: identity.isConversationArchived(conversationId),
      providerArchive: null,
    };
  }
  try {
    const result = await archiveConversation(identity, archiver, {
      conversationId,
      force,
      reason: 'Stopped with dispatch stop --archive',
      syncProvider: true,
    });
    if (result.isErr()) {
      return {
        archiveError: result.error.message,
        archived: identity.isConversationArchived(conversationId),
        providerArchive: null,
      };
    }
    return {
      archiveError: null,
      archived: true,
      providerArchive: result.value.archive.providerArchive,
    };
  } catch {
    return {
      archiveError: 'Could not archive the stopped agent',
      archived: identity.isConversationArchived(conversationId),
      providerArchive: null,
    };
  }
};

/**
 * Whether a graceful stop has to wait. Returns the refusal, or the receipt of an
 * armed teardown, and null when the agent and its children can stop now.
 */
const holdUntilTurnEnd = (
  identity: IdentityStore,
  request: StopAgentRequest,
  observations: ObservationStore,
  stop: Readonly<{
    operatorReference: string;
    sessionId: string;
    timeoutMs: number;
  }>
): Trails.Result<StopAgentReceipt, Trails.TrailsError> | null => {
  const database = identity.databaseConnection();
  const unresolved = countUnresolvedInboxItems(
    database,
    request.conversationId
  );
  if (unresolved > 0) {
    return Trails.Result.err(
      new Trails.ConflictError(
        `Cannot stop ${request.conversationId} gracefully: ${unresolved} unresolved inbox item(s) remain (use --force to override)`
      )
    );
  }
  const boundary = checkConversationSafeBoundary(
    observations,
    request.conversationId
  );
  const childrenBoundary = checkChildrenGracefulSafety(
    identity,
    observations,
    request.conversationId
  );
  if (boundary.safe && childrenBoundary.safe) {
    return null;
  }
  let blocker = 'unsafe_boundary';
  if (!boundary.safe) {
    blocker = boundary.reason;
  } else if (!childrenBoundary.safe) {
    blocker = childrenBoundary.reason;
  }
  if (request.armAtTurnEnd !== true) {
    return Trails.Result.err(
      new Trails.ConflictError(
        `Cannot stop ${request.conversationId} gracefully (${blocker}); pass armAtTurnEnd: true to arm Stop-hook teardown or force: true to force close`
      )
    );
  }
  persistTeardownArm(database, request, stop.operatorReference, stop.timeoutMs);
  return Trails.Result.ok({
    action: 'armed',
    archiveError: null,
    archived: identity.isConversationArchived(request.conversationId),
    armed: true,
    blockId: request.expectedBlockId,
    childrenStopped: [],
    confirmedAbsent: false,
    conversationId: request.conversationId,
    exitMethod: 'none',
    historyPreserved: true,
    providerArchive: null,
    sessionId: stop.sessionId,
    tombstoned: false,
  });
};

/**
 * Safely stops a live managed agent via graceful `/exit`, armed turn-boundary
 * teardown, or explicit `--force` block close while confirming cross-session
 * absence and preserving conversation/inbox history.
 */
export const stopManagedAgent = async (
  identity: IdentityStore,
  request: StopAgentRequest,
  client: AgentStopClient,
  observations?: ObservationStore,
  archiver?: ConversationArchiver
): Promise<Trails.Result<StopAgentReceipt, Trails.TrailsError>> => {
  if (!request.confirm) {
    return Trails.Result.err(
      new Trails.ValidationError('Explicit operator confirmation is required')
    );
  }
  const opRef = normalizeOperatorReference(request.operatorReference);
  if (opRef.isErr()) {
    return opRef;
  }
  const timeoutMs = Math.max(
    100,
    request.gracefulTimeoutMs ?? DEFAULT_GRACEFUL_STOP_TIMEOUT_MS
  );
  const database = identity.databaseConnection();
  migrateAgentStopTables(database);
  const obs = observations ?? new ObservationStore(identity);

  try {
    const verified = verifyExactBindingAndLiveProcess(
      identity,
      request,
      client
    );
    if (verified.isErr()) {
      return verified;
    }
    const { bindingGeneration, liveSessionId, nativeSessionId, provider } =
      verified.value;
    const force = request.force === true;
    const restart = request.restart === true && !force;

    if (!force && !restart) {
      const settled = holdUntilTurnEnd(identity, request, obs, {
        operatorReference: opRef.value,
        sessionId: liveSessionId,
        timeoutMs,
      });
      if (settled !== null) {
        return settled;
      }
    }

    let exitMethod: StopAgentReceipt['exitMethod'] = 'none';
    if (force) {
      exitMethod = 'force_close';
      const closed = client.forceCloseBlock({
        blockId: request.expectedBlockId,
        expectedInstanceId: request.expectedInstanceId,
        sessionId: liveSessionId,
      });
      if (!closed) {
        return Trails.Result.err(
          new Trails.ConflictError(
            `Failed to force-close Rex block ${request.expectedBlockId}`
          )
        );
      }
    } else {
      const sent = await sendExit(client, request, liveSessionId, timeoutMs);
      if (sent.isErr()) {
        return sent;
      }
      exitMethod = sent.value;
    }

    const confirmedAbsent = await waitForConfirmedAbsence(client, {
      blockId: request.expectedBlockId,
      expectedInstanceId: request.expectedInstanceId,
      timeoutMs,
    });
    if (!confirmedAbsent) {
      return Trails.Result.err(
        new Trails.ConflictError(
          `Rex block ${request.expectedBlockId} is still present or unverified after ${timeoutMs}ms (use --force for stuck sessions)`
        )
      );
    }

    let reason = force ? 'forced_stop' : 'graceful_stop';
    if (restart) {
      reason = RESTART_TOMBSTONE_REASON;
    }
    recordTombstoneAndCloseBinding(identity, {
      bindingGeneration,
      blockId: request.expectedBlockId,
      conversationId: request.conversationId,
      hostId: request.hostId,
      nativeSessionId,
      provider,
      reason,
    });

    const childrenStopped = restart
      ? []
      : await teardownNonOutlivingChildren(
          identity,
          request.conversationId,
          request.expectedInstanceId,
          client,
          force
        );

    const archived = await archiveAfterStop(identity, archiver, request, force);

    return Trails.Result.ok({
      action: force ? 'forced' : 'graceful',
      armed: false,
      blockId: request.expectedBlockId,
      childrenStopped,
      confirmedAbsent: true,
      conversationId: request.conversationId,
      exitMethod,
      historyPreserved: true,
      sessionId: liveSessionId,
      tombstoned: true,
      ...archived,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not stop managed agent session', error)
    );
  }
};

/**
 * Executes an armed turn-boundary teardown when a `Stop` hook arrives or the
 * daemon retries it. The exit goes out at most once per arm; one that Rex
 * refused did not go out and may be tried again, a limited number of times.
 */
export const executeArmedTeardownIfPending = async (
  identity: IdentityStore,
  conversationId: string,
  client: AgentStopClient,
  observations?: ObservationStore,
  archiver?: ConversationArchiver
): Promise<Trails.Result<StopAgentReceipt | null, Trails.TrailsError>> => {
  const arm = getArmedTeardown(identity, conversationId);
  if (arm === null) {
    return Trails.Result.ok(null);
  }
  if (arm.triggeredAt !== null) {
    return Trails.Result.err(exitNotSentAgain(arm));
  }
  let sentElsewhere = false;
  const outcome = await stopManagedAgent(
    identity,
    {
      archive: arm.archiveOnStop,
      armAtTurnEnd: false,
      confirm: true,
      conversationId: arm.conversationId,
      expectedBlockId: arm.expectedBlockId,
      expectedInstanceId: arm.expectedInstanceId,
      expectedProcessGeneration: arm.expectedProcessGeneration,
      expectedProcessPid: arm.expectedProcessPid,
      expectedSessionId: arm.expectedSessionId,
      force: false,
      gracefulTimeoutMs: arm.gracefulTimeoutMs,
      hostId: arm.hostId,
      operatorReference: arm.operatorReference,
    },
    {
      ...client,
      sendGracefulExit: (target) => {
        // The send is recorded after every read that can fail without sending
        // and immediately before the command is handed to Rex.
        if (target.blockId !== arm.expectedBlockId) {
          return client.sendGracefulExit(target);
        }
        const claimedAt = new Date().toISOString();
        if (!claimArmedExitSend(identity, arm, claimedAt)) {
          sentElsewhere = true;
          return { method: 'send_submit', sent: false };
        }
        const send = client.sendGracefulExit(target);
        if (!send.sent && send.refused === true) {
          recordArmedExitRefusal(identity, arm, claimedAt);
        }
        return send;
      },
    },
    observations,
    archiver
  );
  return sentElsewhere && outcome.isErr()
    ? Trails.Result.err(exitNotSentAgain(arm))
    : outcome;
};
