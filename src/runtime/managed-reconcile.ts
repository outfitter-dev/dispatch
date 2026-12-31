import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { internalError } from '../store/identity/errors.js';
import { normalizeLegacyStationIntentJson } from '../store/identity/host-migration.js';
import type { IdentityStore } from '../store/identity/store.js';
import type {
  ManagedLaunchTarget,
  RexLaunchReceipt,
  RexLaunchWindow,
} from './managed-launch.js';
import { migrateManagedLaunches } from './managed-launch-schema.js';

export type ManagedRexBlock = Readonly<{
  blockId: string;
  sessionId: string;
  windowId: string | null;
  process?: Readonly<{
    pid: number | null;
    generation: string | null;
    lastExit?: Readonly<{ exitCode: number }> | null;
  }>;
}>;

export type ManagedRexSnapshot = Readonly<{
  server: string;
  instanceId: string;
  /** Complete across all sessions, including detached blocks. */
  complete: boolean;
  sessions: readonly Readonly<{ sessionId: string; label: string }>[];
  blocks: readonly ManagedRexBlock[];
}>;

export type ManagedReconcileClient = Readonly<{
  inspect: (
    target: ManagedLaunchTarget,
    runtime: RexLaunchWindow
  ) => ManagedRexSnapshot;
}>;

export type ManagedReconciliation = Readonly<{
  idempotencyKey: string;
  conversationId: string;
  generation: number;
  state: 'running' | 'exited' | 'missing' | 'stale' | 'unknown';
  lifecycleClosed: boolean;
  exitVerified: boolean;
  exitCode: number | null;
}>;

interface LaunchRow {
  idempotencyKey: string;
  conversationId: string;
  generation: number;
  intent: string;
  receipt: string | null;
  state: string;
}

const windowSchema = z.strictObject({
  blockId: z.string().regex(/^block:.+/),
  cliVersion: z.string().optional(),
  layerId: z
    .string()
    .regex(/^layer:.+/)
    .nullish(),
  placement: z.enum(['detached', 'float', 'window']).optional(),
  windowId: z
    .string()
    .regex(/^window:.+/)
    .nullable(),
});
const runtimeSchema = windowSchema.extend({
  processGeneration: z.string().min(1),
  processPid: z.number().int().positive(),
});

export const managedReconciliationSchema = z.object({
  conversationId: z.string(),
  exitCode: z.number().int().nullable(),
  exitVerified: z.boolean(),
  generation: z.number().int().positive(),
  idempotencyKey: z.string(),
  lifecycleClosed: z.boolean(),
  state: z.enum(['running', 'exited', 'missing', 'stale', 'unknown']),
});

export const recentManagedClosures = (
  identity: IdentityStore,
  hostId: string
): readonly ManagedReconciliation[] => {
  const database = identity.databaseConnection();
  if (
    database
      .query(
        "SELECT 1 FROM sqlite_master WHERE name = 'managed_rex_reconciliations'"
      )
      .get() === null
  ) {
    return [];
  }
  return database
    .query<{ evidence: string }, [string]>(
      `SELECT r.evidence FROM managed_rex_reconciliations r
       JOIN managed_rex_launches l USING (host_id, idempotency_key)
       WHERE r.host_id = ? AND l.state = 'closed'
       ORDER BY r.rowid DESC LIMIT 20`
    )
    .all(hostId)
    .map(({ evidence }) =>
      managedReconciliationSchema.parse(JSON.parse(evidence))
    );
};

const unknownObservation = {
  exitCode: null,
  exitVerified: false,
  state: 'unknown',
} as const;
const staleObservation = { ...unknownObservation, state: 'stale' } as const;

export const ensureManagedReconciliations = (database: Database): void => {
  database.run(`CREATE TABLE IF NOT EXISTS managed_rex_reconciliations (
    host_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    evidence TEXT NOT NULL,
    PRIMARY KEY(host_id, idempotency_key),
    FOREIGN KEY(host_id, idempotency_key) REFERENCES managed_rex_launches(host_id, idempotency_key)
  ) STRICT`);
};

const classifyProcess = (
  process: ManagedRexBlock['process'],
  runtime: RexLaunchReceipt
): Pick<ManagedReconciliation, 'state' | 'exitVerified' | 'exitCode'> => {
  if (process === undefined || process.generation === null) {
    return unknownObservation;
  }
  if (
    process.generation !== runtime.processGeneration ||
    (process.pid !== null && process.pid !== runtime.processPid)
  ) {
    return staleObservation;
  }
  if (process.lastExit !== undefined && process.lastExit !== null) {
    return process.pid === null &&
      Number.isSafeInteger(process.lastExit.exitCode)
      ? {
          exitCode: process.lastExit.exitCode,
          exitVerified: true,
          state: 'exited',
        }
      : unknownObservation;
  }
  return process.pid === runtime.processPid
    ? { ...unknownObservation, state: 'running' }
    : unknownObservation;
};

const classify = (
  target: ManagedLaunchTarget,
  runtime: RexLaunchWindow,
  snapshot: ManagedRexSnapshot
): Pick<ManagedReconciliation, 'state' | 'exitVerified' | 'exitCode'> => {
  const { workspace } = target;
  if (
    snapshot.server !== workspace.server ||
    snapshot.instanceId !== workspace.instanceId
  ) {
    return staleObservation;
  }
  if (!snapshot.complete) {
    return unknownObservation;
  }
  const sessions = snapshot.sessions.filter(
    (session) => session.sessionId === workspace.sessionId
  );
  // A closed session takes its blocks with it, so a launch whose recorded
  // session is gone is judged by whether its block still exists anywhere.
  if (
    sessions.length > 1 ||
    (sessions[0] !== undefined && sessions[0].label !== workspace.sessionLabel)
  ) {
    return staleObservation;
  }
  const matches = snapshot.blocks.filter(
    (block) => block.blockId === runtime.blockId
  );
  if (matches.length === 0) {
    return { ...unknownObservation, state: 'missing' };
  }
  const [block] = matches;
  // session.transfer_window moves a live window across sessions on the same
  // server instance while keeping windowId, blockId, and the running process.
  // Keep that launch live and classify its process across sessions, while still
  // holding unexpected window moves or duplicate block observations as stale.
  if (
    matches.length !== 1 ||
    block === undefined ||
    block.windowId !== runtime.windowId
  ) {
    return staleObservation;
  }
  const processReceipt = runtimeSchema.safeParse(runtime);
  return processReceipt.success
    ? classifyProcess(block.process, processReceipt.data)
    : unknownObservation;
};

/** Records observed lifecycle facts. Rex owns automatic pane closure on program exit. */
export const reconcileManagedLaunches = (
  identity: IdentityStore,
  hostId: string,
  client: ManagedReconcileClient
): Trails.Result<readonly ManagedReconciliation[], Trails.TrailsError> => {
  try {
    const database = identity.databaseConnection();
    const exists = database
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_launches'"
      )
      .get();
    if (exists === null) {
      return Trails.Result.ok([]);
    }
    migrateManagedLaunches(database);
    ensureManagedReconciliations(database);
    const launches = database
      .query<LaunchRow, [string]>(
        `SELECT idempotency_key AS idempotencyKey, conversation_id AS conversationId,
       generation, intent, receipt, state FROM managed_rex_launches
       WHERE host_id = ? AND state <> 'closed' ORDER BY idempotency_key`
      )
      .all(hostId);
    const results: ManagedReconciliation[] = [];
    for (const launch of launches) {
      let observation: Pick<
        ManagedReconciliation,
        'state' | 'exitVerified' | 'exitCode'
      > = {
        exitCode: null,
        exitVerified: false,
        state: 'unknown',
      };
      if (launch.receipt !== null) {
        try {
          const { target }: { target: ManagedLaunchTarget } = JSON.parse(
            normalizeLegacyStationIntentJson(launch.intent)
          );
          const receipt: unknown = JSON.parse(launch.receipt);
          const runtime = runtimeSchema.safeParse(receipt);
          const recorded = runtime.success
            ? runtime.data
            : windowSchema.parse(receipt);
          if (
            target.hostId === hostId &&
            target.canonicalConversationId === launch.conversationId &&
            target.generation === launch.generation
          ) {
            observation = classify(
              target,
              recorded,
              client.inspect(target, recorded)
            );
          }
        } catch {
          // An interrupted inspection supplies no lifecycle evidence.
        }
      }
      const result: ManagedReconciliation = {
        ...observation,
        conversationId: launch.conversationId,
        generation: launch.generation,
        idempotencyKey: launch.idempotencyKey,
        lifecycleClosed:
          observation.state === 'exited' || observation.state === 'missing',
      };
      if (launch.receipt === null) {
        results.push(result);
        continue;
      }
      database.transaction(() => {
        const updated = database.run(
          `UPDATE managed_rex_launches SET state = ? WHERE host_id = ? AND idempotency_key = ?
           AND state = ? AND intent = ? AND receipt IS ?`,
          [
            result.lifecycleClosed ? 'closed' : launch.state,
            hostId,
            launch.idempotencyKey,
            launch.state,
            launch.intent,
            launch.receipt,
          ]
        );
        if (updated.changes !== 1) {
          throw new Error('Managed launch changed during reconciliation');
        }
        database.run(
          `INSERT INTO managed_rex_reconciliations (host_id, idempotency_key, evidence)
           VALUES (?, ?, ?) ON CONFLICT(host_id, idempotency_key) DO UPDATE SET evidence = excluded.evidence`,
          [hostId, launch.idempotencyKey, JSON.stringify(result)]
        );
      })();
      results.push(result);
    }
    return Trails.Result.ok(results);
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not reconcile managed Rex launches', error)
    );
  }
};
