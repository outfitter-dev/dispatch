import type { Database } from 'bun:sqlite';

import { managedReconciliationSchema } from '../runtime/managed-reconcile.js';
import type { ManagedReconciliation } from '../runtime/managed-reconcile.js';

const BASELINE_SOURCE = 'exit-reports';

export const ensureCursorTable = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS worker_event_cursors (
      host_id TEXT NOT NULL,
      source TEXT NOT NULL,
      last_cursor INTEGER NOT NULL CHECK(last_cursor >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(host_id, source)
    ) STRICT
  `);
};

const tableExists = (database: Database, name: string): boolean =>
  database
    .query<{ present: number }, [string]>(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?"
    )
    .get(name) !== null;

/** An unreported exit can predate a new subscription even when the worker is down. */
export const lastClosedGeneration = (
  database: Database,
  hostId: string,
  conversationId: string
): number => {
  if (!tableExists(database, 'managed_rex_launches')) {
    return 0;
  }
  return (
    database
      .query<{ generation: number | null }, [string, string]>(
        "SELECT max(generation) AS generation FROM managed_rex_launches WHERE host_id=? AND conversation_id=? AND state='closed'"
      )
      .get(hostId, conversationId)?.generation ?? 0
  );
};

/** A closed launch with the block it ran in, from the launch's own record. */
export type ClosedLaunch = ManagedReconciliation &
  Readonly<{ blockId: string | null }>;

export type ExitReports = Readonly<{
  /** Records the report. False when it was already recorded. */
  claim: (exit: ManagedReconciliation) => boolean;
  /** Launches that reconciliation closed and no daemon has reported yet. */
  pending: () => readonly ClosedLaunch[];
}>;

/**
 * Tracks which closed managed launches this host has reported, so an exit is
 * reported from recorded state whichever process observed it. Requires the
 * `worker_event_cursors` table.
 */
export const createExitReports = (
  options: Readonly<{
    clock: () => Date;
    database: Database;
    hostId: string;
  }>
): ExitReports => {
  const { database, hostId } = options;
  database.run(`
    CREATE TABLE IF NOT EXISTS worker_reported_exits (
      host_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      generation INTEGER NOT NULL,
      reported_at TEXT NOT NULL,
      PRIMARY KEY(host_id, idempotency_key, generation)
    ) STRICT
  `);
  // Launches closed before this host first tracked reports are history, not news.
  database
    .transaction(() => {
      const baselined = database.run(
        `INSERT INTO worker_event_cursors(host_id, source, last_cursor, updated_at)
         VALUES (?, ?, 0, ?) ON CONFLICT(host_id, source) DO NOTHING`,
        [hostId, BASELINE_SOURCE, options.clock().toISOString()]
      );
      if (
        baselined.changes === 1 &&
        tableExists(database, 'managed_rex_launches')
      ) {
        database.run(
          `INSERT INTO worker_reported_exits(host_id, idempotency_key, generation, reported_at)
           SELECT host_id, idempotency_key, generation, ?
           FROM managed_rex_launches WHERE host_id = ? AND state = 'closed'
           ON CONFLICT DO NOTHING`,
          [options.clock().toISOString(), hostId]
        );
      }
    })
    .immediate();

  let sourcesReady = false;
  const pending = (): readonly ClosedLaunch[] => {
    sourcesReady ||=
      tableExists(database, 'managed_rex_launches') &&
      tableExists(database, 'managed_rex_reconciliations');
    if (!sourcesReady) {
      return [];
    }
    return database
      .query<{ blockId: string | null; evidence: string }, [string]>(
        `SELECT r.evidence,
                CASE WHEN json_valid(l.receipt)
                  THEN json_extract(l.receipt, '$.blockId') END AS blockId
         FROM managed_rex_launches l
         JOIN managed_rex_reconciliations r USING (host_id, idempotency_key)
         WHERE l.host_id = ? AND l.state = 'closed'
           AND json_extract(r.evidence, '$.lifecycleClosed') = 1
           AND json_extract(r.evidence, '$.generation') = l.generation
           AND NOT EXISTS (
             SELECT 1 FROM worker_reported_exits x
             WHERE x.host_id = l.host_id
               AND x.idempotency_key = l.idempotency_key
               AND x.generation = l.generation
           )
         ORDER BY l.idempotency_key`
      )
      .all(hostId)
      .flatMap(({ blockId, evidence }) => {
        const parsed = managedReconciliationSchema.safeParse(
          JSON.parse(evidence)
        );
        return parsed.success
          ? [
              {
                ...parsed.data,
                blockId: typeof blockId === 'string' ? blockId : null,
              },
            ]
          : [];
      });
  };

  const claim = (exit: ManagedReconciliation): boolean =>
    database.run(
      `INSERT INTO worker_reported_exits(host_id, idempotency_key, generation, reported_at)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [
        hostId,
        exit.idempotencyKey,
        exit.generation,
        options.clock().toISOString(),
      ]
    ).changes === 1;

  return { claim, pending };
};
