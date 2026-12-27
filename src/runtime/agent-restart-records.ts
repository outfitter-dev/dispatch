import type { Database } from 'bun:sqlite';

import { z } from 'zod';

import { normalizeLegacyStationIntentJson } from '../store/identity/host-migration.js';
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

const launchedProcessSchema = z.object({
  blockId: z.string(),
  processGeneration: z.string(),
  processPid: z.number(),
});

/** The process that the launch of this generation left on record. */
export const readLaunchedProcess = (
  database: Database,
  conversationId: string,
  generation: number
): z.infer<typeof launchedProcessSchema> | null => {
  migrateManagedLaunches(database);
  const row = database
    .query<{ receipt: string }, [string, number]>(
      `SELECT receipt FROM managed_rex_launches
       WHERE conversation_id = ? AND generation = ? AND receipt IS NOT NULL
       ORDER BY rowid DESC LIMIT 1`
    )
    .get(conversationId, generation);
  const receipt =
    row === null
      ? null
      : launchedProcessSchema.safeParse(JSON.parse(row.receipt));
  return receipt?.success === true ? receipt.data : null;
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
