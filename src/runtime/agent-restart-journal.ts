import type { Database } from 'bun:sqlite';

import type { Provider } from '../store/identity/types.js';
import {
  migrateAgentStopTables,
  RESTART_TOMBSTONE_REASON,
} from './agent-stop.js';

/**
 * One row per agent, for its latest restart. It is written before `/exit` is
 * sent, so a later run knows about an exit that nobody saw complete.
 */
const migrateRestartJournal = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS managed_agent_restarts (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
      host_id TEXT NOT NULL REFERENCES hosts(id),
      generation INTEGER NOT NULL CHECK(generation > 0),
      instance_id TEXT NOT NULL,
      block_id TEXT NOT NULL,
      process_pid INTEGER NOT NULL CHECK(process_pid > 0),
      process_generation TEXT NOT NULL,
      exit_requested_at INTEGER NOT NULL,
      resume_started_at INTEGER
    ) STRICT
  `);
};

/** The exact process that a restart asked to exit. Times are epoch ms. */
export type RequestedExit = Readonly<{
  blockId: string;
  conversationId: string;
  exitRequestedAt: number;
  generation: number;
  hostId: string;
  instanceId: string;
  processGeneration: string;
  processPid: number;
}>;

/**
 * Claims the exit of this session. False means that another run already asked
 * for it.
 */
export const claimRequestedExit = (
  database: Database,
  exit: RequestedExit
): boolean => {
  migrateRestartJournal(database);
  const claimed = database.run(
    `INSERT INTO managed_agent_restarts(
       conversation_id, host_id, generation, instance_id, block_id,
       process_pid, process_generation, exit_requested_at, resume_started_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(conversation_id) DO UPDATE SET
       host_id = excluded.host_id, generation = excluded.generation,
       instance_id = excluded.instance_id, block_id = excluded.block_id,
       process_pid = excluded.process_pid,
       process_generation = excluded.process_generation,
       exit_requested_at = excluded.exit_requested_at, resume_started_at = NULL
     WHERE managed_agent_restarts.generation < excluded.generation`,
    [
      exit.conversationId,
      exit.hostId,
      exit.generation,
      exit.instanceId,
      exit.blockId,
      exit.processPid,
      exit.processGeneration,
      exit.exitRequestedAt,
    ]
  );
  return claimed.changes === 1;
};

/** Only for an exit that Rex refused, which therefore never went out. */
export const forgetRequestedExit = (
  database: Database,
  { conversationId, generation }: RequestedExit
): void => {
  database.run(
    'DELETE FROM managed_agent_restarts WHERE conversation_id = ? AND generation = ?',
    [conversationId, generation]
  );
};

export const readRequestedExit = (
  database: Database,
  conversationId: string,
  generation: number
): RequestedExit | null => {
  migrateRestartJournal(database);
  return database
    .query<RequestedExit, [string, number]>(
      `SELECT conversation_id AS conversationId, host_id AS hostId, generation,
              instance_id AS instanceId, block_id AS blockId,
              process_pid AS processPid, process_generation AS processGeneration,
              exit_requested_at AS exitRequestedAt
       FROM managed_agent_restarts
       WHERE conversation_id = ? AND generation = ?`
    )
    .get(conversationId, generation);
};

export const recordResumeStart = (
  database: Database,
  conversationId: string,
  generation: number,
  startedAt: number
): void => {
  migrateRestartJournal(database);
  database.run(
    `UPDATE managed_agent_restarts SET resume_started_at = ?
     WHERE conversation_id = ? AND generation = ?`,
    [startedAt, conversationId, generation]
  );
};

export const readResumeStart = (
  database: Database,
  conversationId: string,
  generation: number
): number | null => {
  migrateRestartJournal(database);
  return (
    database
      .query<{ startedAt: number | null }, [string, number]>(
        `SELECT resume_started_at AS startedAt FROM managed_agent_restarts
         WHERE conversation_id = ? AND generation = ?`
      )
      .get(conversationId, generation)?.startedAt ?? null
  );
};

/**
 * Agents that a restart asked to exit and that have no newer session. One that
 * someone stopped on purpose since then is left stopped.
 */
export const listInterruptedRestarts = (
  database: Database,
  hostId: string
): Readonly<{ agentId: string; provider: Provider }>[] => {
  migrateAgentStopTables(database);
  migrateRestartJournal(database);
  return database
    .query<{ agentId: string; provider: Provider }, [string, string]>(
      `SELECT r.conversation_id AS agentId, rb.provider
       FROM managed_agent_restarts AS r
       JOIN runtime_bindings AS rb
         ON rb.conversation_id = r.conversation_id
        AND rb.generation = r.generation
       JOIN conversations AS c ON c.id = r.conversation_id
       LEFT JOIN managed_session_tombstones AS t
         ON t.conversation_id = r.conversation_id
        AND t.binding_generation = r.generation
       WHERE r.host_id = ? AND rb.is_current = 1 AND c.archived_at IS NULL
         AND (t.reason IS NULL OR t.reason = ?)
       ORDER BY r.exit_requested_at, r.conversation_id`
    )
    .all(hostId, RESTART_TOMBSTONE_REASON);
};
