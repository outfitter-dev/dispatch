import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ProviderArchiveOutcome } from '../store/identity/types.js';
import type {
  ProviderArchiveAdapter,
  ProviderArchiveRequest,
} from './archive.js';
import {
  isCodexQueueThreadId,
  resolveCodexExecutable,
  runCodexQueueCommand,
} from './codex-queue.js';
import type {
  CodexQueueCommandRunner,
  CodexQueueRunResult,
} from './codex-queue.js';

const COMMAND_DEADLINE_MS = 15_000;
const OUTPUT_LIMIT_BYTES = 16 * 1024;
const DEFAULT_PROFILE = 'default';

type Action = ProviderArchiveRequest['action'];

const BUSY = /\b(?:lock(?:ed)?|busy|in use|active turn)\b/i;

/** Where a session's rollout lives once it is in the requested state. */
const SETTLED_DIRECTORY: Record<Action, string> = {
  archive: 'archived_sessions',
  unarchive: 'sessions',
};

/** Where its rollout lives before the action moves it. */
const SOURCE_DIRECTORY: Record<Action, string> = {
  archive: 'sessions',
  unarchive: 'archived_sessions',
};

export type CodexArchiveAdapterOptions = Readonly<{
  /** CODEX_HOME for the child and for the read-only state check. */
  codexHome?: string | undefined;
  /** Executable path or name; a bare name is looked up on PATH. */
  codexPath?: string | undefined;
  runner?: CodexQueueCommandRunner;
}>;

type Step = Readonly<{ ok: true }> | Readonly<{ error: string; ok: false }>;

const failed = (error: string): ProviderArchiveOutcome => ({
  error,
  status: 'failed',
});

const unsupported = (reason: string): ProviderArchiveOutcome => ({
  reason,
  status: 'unsupported',
});

const codexHomeFor = (options: CodexArchiveAdapterOptions): string =>
  options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');

/** Reads, never writes, whether a rollout for the session is in a directory. */
const hasRolloutIn = async (
  directory: string,
  sessionId: string
): Promise<boolean> => {
  // Codex may compress a cold rollout, so match `.jsonl.zst` as well.
  const glob = new Bun.Glob(
    `**/rollout-*${sessionId.toLowerCase()}.{jsonl,jsonl.zst}`
  );
  try {
    for await (const _match of glob.scan({ cwd: directory, onlyFiles: true })) {
      return true;
    }
  } catch {
    // A missing directory means no rollout is there.
  }
  return false;
};

/**
 * Classifies a non-zero exit by where the rollout is, not by Codex's wording,
 * which changes between releases (0.177 says only "failed to archive
 * session"). A rollout already in the requested place, with none left in the
 * place it moves from, means a repeat request, so it is synced. A rollout in
 * both places is not settled and stays a failure.
 */
const classifyRefusal = async (
  action: Action,
  sessionId: string,
  run: CodexQueueRunResult,
  codexHome: string
): Promise<Step> => {
  const inSource = await hasRolloutIn(
    join(codexHome, SOURCE_DIRECTORY[action]),
    sessionId
  );
  if (
    !inSource &&
    (await hasRolloutIn(join(codexHome, SETTLED_DIRECTORY[action]), sessionId))
  ) {
    return { ok: true };
  }
  if (BUSY.test(run.stderr)) {
    return {
      error: `Codex session ${sessionId} is busy; retry once its turn ends`,
      ok: false,
    };
  }
  if (!inSource) {
    return { error: `Codex has no session ${sessionId}`, ok: false };
  }
  return {
    error: `codex ${action} exited with code ${run.exitCode}`,
    ok: false,
  };
};

const runStep = async (
  action: Action,
  sessionId: string,
  executable: string,
  options: CodexArchiveAdapterOptions
): Promise<Step> => {
  const runner = options.runner ?? runCodexQueueCommand;
  let run: CodexQueueRunResult;
  try {
    run = await runner({
      argv: [executable, action, sessionId],
      deadlineMs: COMMAND_DEADLINE_MS,
      ...(options.codexHome === undefined
        ? {}
        : { env: { CODEX_HOME: options.codexHome } }),
      outputLimitBytes: OUTPUT_LIMIT_BYTES,
    });
  } catch {
    return { error: `codex ${action} could not be run`, ok: false };
  }
  if (run.timedOut) {
    return { error: `codex ${action} timed out`, ok: false };
  }
  if (run.exitCode === 0) {
    return { ok: true };
  }
  return classifyRefusal(action, sessionId, run, codexHomeFor(options));
};

/** Checks the request before anything runs, returning why it cannot. */
const precheck = (
  request: ProviderArchiveRequest
): ProviderArchiveOutcome | null => {
  if (request.localHost === null) {
    return {
      reason:
        'Local host could not be determined; set DISPATCH_HOST_ID or DISPATCH_HOST_NAME and retry',
      status: 'pending',
    };
  }
  if (!request.localHost) {
    return unsupported(
      'Codex archive runs only on the host that owns the session'
    );
  }
  if (request.nativeKeys.length === 0) {
    return unsupported('No Codex session is recorded for this agent');
  }
  const unmapped = request.nativeKeys.find(
    (key) => key.profileKey !== DEFAULT_PROFILE
  );
  if (unmapped !== undefined) {
    return unsupported(
      `Codex profile ${unmapped.profileKey} has no archive mapping`
    );
  }
  const invalid = request.nativeKeys.find(
    (key) => !isCodexQueueThreadId(key.nativeConversationId)
  );
  return invalid === undefined
    ? null
    : failed('Codex session id must be a UUID');
};

/**
 * Mirrors Dispatch's canonical archive into Codex with `codex archive` and
 * `codex unarchive`. It never writes Codex's state or rollout files itself,
 * and it never deletes a session.
 */
export const createCodexArchiveAdapter = (
  options: CodexArchiveAdapterOptions = {}
): ProviderArchiveAdapter => ({
  provider: 'codex',
  sync: async (request) => {
    const refused = precheck(request);
    if (refused !== null) {
      return refused;
    }
    const executable = resolveCodexExecutable(options.codexPath);
    if (executable === null) {
      return failed('Codex executable is unavailable');
    }
    for (const key of request.nativeKeys) {
      const step = await runStep(
        request.action,
        key.nativeConversationId,
        executable,
        options
      );
      if (!step.ok) {
        return failed(step.error);
      }
    }
    return { status: 'synced' };
  },
});
