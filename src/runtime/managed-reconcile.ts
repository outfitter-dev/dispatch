import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import type {
  ManagedLaunchTarget,
  RexLaunchReceipt,
} from './managed-launch.js';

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
    runtime: RexLaunchReceipt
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

const runtimeSchema = z.object({
  blockId: z.string().regex(/^block:.+/),
  processGeneration: z.string().min(1),
  processPid: z.number().int().positive(),
  windowId: z.string().regex(/^window:.+/),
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
  stationId: string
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
       JOIN managed_rex_launches l USING (station_id, idempotency_key)
       WHERE r.station_id = ? AND l.state = 'closed'
       ORDER BY r.rowid DESC LIMIT 20`
    )
    .all(stationId)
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
  runtime: RexLaunchReceipt,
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
  if (sessions.length !== 1 || sessions[0]?.label !== workspace.sessionLabel) {
    return staleObservation;
  }
  const matches = snapshot.blocks.filter(
    (block) => block.blockId === runtime.blockId
  );
  if (matches.length === 0) {
    return { ...unknownObservation, state: 'missing' };
  }
  const [block] = matches;
  if (
    matches.length !== 1 ||
    block?.sessionId !== workspace.sessionId ||
    block.windowId !== runtime.windowId
  ) {
    return staleObservation;
  }
  return classifyProcess(block.process, runtime);
};

/** Records observed lifecycle facts. Rex owns automatic pane closure on program exit. */
export const reconcileManagedLaunches = (
  identity: IdentityStore,
  stationId: string,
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
    database.run(`CREATE TABLE IF NOT EXISTS managed_rex_reconciliations (
      station_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      evidence TEXT NOT NULL,
      PRIMARY KEY(station_id, idempotency_key),
      FOREIGN KEY(station_id, idempotency_key) REFERENCES managed_rex_launches(station_id, idempotency_key)
    ) STRICT`);
    const launches = database
      .query<LaunchRow, [string]>(
        `SELECT idempotency_key AS idempotencyKey, conversation_id AS conversationId,
       generation, intent, receipt, state FROM managed_rex_launches
       WHERE station_id = ? AND state <> 'closed' ORDER BY idempotency_key`
      )
      .all(stationId);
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
            launch.intent
          );
          const runtime = runtimeSchema.parse(JSON.parse(launch.receipt));
          if (
            target.stationId === stationId &&
            target.canonicalConversationId === launch.conversationId &&
            target.generation === launch.generation
          ) {
            observation = classify(
              target,
              runtime,
              client.inspect(target, runtime)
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
      database.transaction(() => {
        const updated = database.run(
          `UPDATE managed_rex_launches SET state = ? WHERE station_id = ? AND idempotency_key = ?
           AND state = ? AND intent = ? AND receipt IS ?`,
          [
            result.lifecycleClosed ? 'closed' : launch.state,
            stationId,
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
          `INSERT INTO managed_rex_reconciliations (station_id, idempotency_key, evidence)
           VALUES (?, ?, ?) ON CONFLICT(station_id, idempotency_key) DO UPDATE SET evidence = excluded.evidence`,
          [stationId, launch.idempotencyKey, JSON.stringify(result)]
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
