import type { Database } from 'bun:sqlite';

import { z } from 'zod';

import { normalizeLegacyStationIntentJson } from '../store/identity/host-migration.js';
import type { Provider } from '../store/identity/types.js';
import {
  migrateAgentStopTables,
  RESTART_TOMBSTONE_REASON,
} from './agent-stop.js';
import { migrateCodexStarts } from './codex-start.js';
import { migrateManagedLaunches } from './managed-launch-schema.js';

const resumeTargetSchema = z.object({
  cwd: z.string(),
  nativeSessionId: z.string(),
  placement: z.enum(['detached', 'float', 'window']).optional(),
  profileKey: z.string(),
  provider: z.enum(['claude', 'codex']),
});

/** Where and as whom an agent was launched, which a resume repeats. */
export type ResumeTarget = z.infer<typeof resumeTargetSchema>;

const launchIntentSchema = z.object({ target: resumeTargetSchema });

export const readResumeTarget = (
  database: Database,
  conversationId: string,
  generation: number
): ResumeTarget | null => {
  migrateManagedLaunches(database);
  const row = database
    .query<{ intent: string }, [string, number]>(
      `SELECT intent FROM managed_rex_launches
       WHERE conversation_id = ? AND generation = ? AND receipt IS NOT NULL
       ORDER BY rowid DESC LIMIT 1`
    )
    .get(conversationId, generation);
  if (row === null) {
    return null;
  }
  const intent = launchIntentSchema.safeParse(
    JSON.parse(normalizeLegacyStationIntentJson(row.intent))
  );
  return intent.success ? intent.data.target : null;
};

const workerIntentSchema = z.object({
  codexArgs: z.array(z.string()).default([]),
});

export type StartedWorker = Readonly<{
  codexArgs: readonly string[];
  launchToken: string;
  mode: 'interactive' | 'oneshot';
}>;

/** The Codex worker that Dispatch started for this conversation, if it did. */
export const readStartedWorker = (
  database: Database,
  conversationId: string
): StartedWorker | null => {
  migrateCodexStarts(database);
  const row = database
    .query<
      {
        intent: string;
        launch_token: string;
        mode: 'interactive' | 'oneshot';
      },
      [string]
    >(
      `SELECT intent, launch_token, mode FROM managed_codex_starts
       WHERE canonical_conversation_id = ? AND readiness = 'ready'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(conversationId);
  return row === null
    ? null
    : {
        codexArgs: workerIntentSchema.parse(JSON.parse(row.intent)).codexArgs,
        launchToken: row.launch_token,
        mode: row.mode,
      };
};

/** Agents that a restart stopped and could not resume. */
export const listInterruptedRestarts = (
  database: Database,
  hostId: string
): Readonly<{ agentId: string; provider: Provider }>[] => {
  migrateAgentStopTables(database);
  return database
    .query<{ agentId: string; provider: Provider }, [string, string]>(
      `SELECT rb.conversation_id AS agentId, rb.provider
       FROM managed_session_tombstones AS t
       JOIN runtime_bindings AS rb
         ON rb.conversation_id = t.conversation_id
        AND rb.generation = t.binding_generation
       JOIN conversations AS c ON c.id = t.conversation_id
       WHERE t.host_id = ? AND t.reason = ? AND rb.is_current = 1
         AND rb.ended_at IS NOT NULL AND c.archived_at IS NULL
       ORDER BY t.tombstoned_at, t.conversation_id`
    )
    .all(hostId, RESTART_TOMBSTONE_REASON);
};

/** Whether a launch of this generation started and was never settled. */
export const hasUnsettledLaunch = (
  database: Database,
  conversationId: string,
  generation: number
): boolean =>
  database
    .query<{ present: number }, [string, number]>(
      `SELECT 1 AS present FROM managed_rex_launches
       WHERE conversation_id = ? AND generation = ? AND state <> 'closed'`
    )
    .get(conversationId, generation) !== null;
