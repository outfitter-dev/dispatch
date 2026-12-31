import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Result, ValidationError } from '@ontrails/core';
import { z } from 'zod';
import { runCodexQueueCommand } from './codex-queue.js';
import type { CodexQueueCommandRunner } from './codex-queue.js';

export const claudeProjectSessionSchema = z
  .string()
  .regex(/^(?:session|cse)_[A-Za-z0-9]{20,64}$/);
export const canonicalClaudeProjectSession = (id: string): string =>
  id.replace(/^cse_/, 'session_');
export type ClaudeProjectSubmission =
  | Readonly<{ status: 'accepted_pending'; nativeSessionId: string }>
  | Readonly<{ status: 'unknown' }>;
export type ClaudeProjectSubmitInput = Readonly<{
  claudePath: string;
  nativeSessionId: string;
  message: string;
}>;

/** Preflight may run before queue admission and is repeated before provider I/O. */
export const validateClaudeProjectExecutable = (
  claudePath: string
): Result<void, ValidationError> => {
  try {
    if (!isAbsolute(claudePath) || !statSync(claudePath).isFile()) {
      throw new Error('unavailable');
    }
    accessSync(claudePath, constants.X_OK);
    return Result.ok();
  } catch {
    return Result.err(
      new ValidationError(
        'Claude executable must be an available absolute path'
      )
    );
  }
};

/** A CLI receipt establishes acceptance only. Every uncertain exit holds retry. */
export const submitClaudeProject = async (
  input: ClaudeProjectSubmitInput,
  run: CodexQueueCommandRunner = runCodexQueueCommand
): Promise<Result<ClaudeProjectSubmission, ValidationError>> => {
  if (
    !claudeProjectSessionSchema.safeParse(input.nativeSessionId).success ||
    !input.message.trim() ||
    input.message.includes('\0') ||
    Buffer.byteLength(input.message) > 65_536
  ) {
    return Result.err(
      new ValidationError('Invalid Claude project session or message')
    );
  }
  const executable = validateClaudeProjectExecutable(input.claudePath);
  if (executable.isErr()) {
    return executable;
  }
  try {
    const outcome = await run({
      argv: [
        input.claudePath,
        '-p',
        '--cloud',
        input.nativeSessionId,
        '--output-format',
        'json',
      ],
      deadlineMs: 15_000,
      outputLimitBytes: 65_536,
      stdin: input.message,
    });
    if (outcome.timedOut || outcome.stdoutTruncated || outcome.exitCode !== 0) {
      return Result.ok({ status: 'unknown' });
    }
    const receipt: unknown = JSON.parse(outcome.stdout);
    const parsed = z
      .object({ ok: z.literal(true), session_id: claudeProjectSessionSchema })
      .safeParse(receipt);
    if (
      !parsed.success ||
      canonicalClaudeProjectSession(parsed.data.session_id) !==
        canonicalClaudeProjectSession(input.nativeSessionId)
    ) {
      return Result.ok({ status: 'unknown' });
    }
    return Result.ok({
      nativeSessionId: canonicalClaudeProjectSession(parsed.data.session_id),
      status: 'accepted_pending',
    });
  } catch {
    return Result.ok({ status: 'unknown' });
  }
};
