import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { Result } from '@ontrails/core';

const COMMAND_DEADLINE_MS = 5000;
const FORCE_KILL_GRACE_MS = 100;
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const UUID_PATTERN =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}';
const UUID_EXACT = new RegExp(`^${UUID_PATTERN}$`);
const ARCHIVED_REFUSAL = new RegExp(
  `\\bsession (${UUID_PATTERN}) is archived\\. Run 'codex unarchive `
);
const RECEIPT_EXACT = new RegExp(
  `^Queued message (${UUID_PATTERN}) for thread (${UUID_PATTERN})\\.\\r?\\n?$`
);

export const isCodexQueueThreadId = (value: string): boolean =>
  UUID_EXACT.test(value);

/**
 * Resolves a configured Codex executable to an absolute, executable file,
 * looking a bare name up on PATH. Returns null when none is usable.
 */
export const resolveCodexExecutable = (
  configuredPath = 'codex'
): string | null => {
  const resolved = isAbsolute(configuredPath)
    ? configuredPath
    : Bun.which(configuredPath);
  if (resolved === null) {
    return null;
  }
  try {
    accessSync(resolved, constants.X_OK);
    return statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
};

export type CodexQueueInput = Readonly<{
  codexPath: string;
  message: string;
  threadId: string;
}>;

export type CodexQueueOutcome =
  | Readonly<{
      queueId: string;
      status: 'accepted_pending';
      threadId: string;
    }>
  | Readonly<{
      status: 'unknown';
    }>;

export type CodexQueueErrorKind = 'rejected' | 'unavailable';
export type CodexQueueErrorReason =
  | 'empty_message'
  | 'executable_not_absolute'
  | 'executable_not_available'
  | 'invalid_message'
  | 'invalid_thread_id'
  | 'thread_archived';

export class CodexQueueError extends Error {
  readonly kind: CodexQueueErrorKind;
  readonly reason: CodexQueueErrorReason;

  constructor(
    kind: CodexQueueErrorKind,
    reason: CodexQueueErrorReason,
    message: string
  ) {
    super(message);
    this.name = 'CodexQueueError';
    this.kind = kind;
    this.reason = reason;
  }
}

export type CodexQueueRunRequest = Readonly<{
  argv: readonly string[];
  deadlineMs: number;
  /** Extra environment for the child, layered over this process's own. */
  env?: Readonly<Record<string, string>>;
  outputLimitBytes: number;
  stdin?: string;
}>;

export type CodexQueueRunResult = Readonly<{
  exitCode: number;
  stderr: string;
  stderrTruncated: boolean;
  stdout: string;
  stdoutTruncated: boolean;
  timedOut: boolean;
}>;

export type CodexQueueCommandRunner = (
  request: CodexQueueRunRequest
) => Promise<CodexQueueRunResult>;

type BoundedOutput = Readonly<{
  text: string;
  truncated: boolean;
}>;

const cancelReader = async (
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<void> => {
  try {
    await reader.cancel();
  } catch {
    // Cancellation is best effort; the operation still remains unknown.
  }
};

const readBoundedOutput = async (
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal
): Promise<BoundedOutput> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let capturedBytes = 0;
  let truncated = false;
  const abortRead = (): void => {
    void cancelReader(reader);
  };
  signal.addEventListener('abort', abortRead, { once: true });
  if (signal.aborted) {
    abortRead();
  }

  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      const available = limit - capturedBytes;
      if (available <= 0) {
        truncated = true;
        continue;
      }
      if (next.value.byteLength > available) {
        chunks.push(next.value.slice(0, available));
        capturedBytes += available;
        truncated = true;
        continue;
      }
      chunks.push(next.value);
      capturedBytes += next.value.byteLength;
    }
    if (signal.aborted) {
      truncated = true;
    }
  } finally {
    signal.removeEventListener('abort', abortRead);
  }

  const bytes = new Uint8Array(capturedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
};

export const runCodexQueueCommand: CodexQueueCommandRunner = async (
  request
) => {
  const child = Bun.spawn([...request.argv], {
    ...(request.env === undefined
      ? {}
      : { env: { ...process.env, ...request.env } }),
    stderr: 'pipe',
    stdin: request.stdin === undefined ? 'ignore' : new Blob([request.stdin]),
    stdout: 'pipe',
  });
  const operationAbort = new AbortController();
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    operationAbort.abort();
    try {
      child.kill();
    } catch {
      // The child may have exited between the deadline and this callback.
    }
    forceKillTimer = setTimeout(() => {
      try {
        child.kill(9);
      } catch {
        // The child may have exited after the first signal.
      }
    }, FORCE_KILL_GRACE_MS);
  }, request.deadlineMs);

  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      readBoundedOutput(
        child.stdout,
        request.outputLimitBytes,
        operationAbort.signal
      ),
      readBoundedOutput(
        child.stderr,
        request.outputLimitBytes,
        operationAbort.signal
      ),
    ]);
    return {
      exitCode,
      stderr: stderr.text,
      stderrTruncated: stderr.truncated,
      stdout: stdout.text,
      stdoutTruncated: stdout.truncated,
      timedOut,
    };
  } catch (error) {
    operationAbort.abort();
    try {
      child.kill(9);
      await child.exited;
    } catch {
      // Preserve the original runner error after best-effort cleanup.
    }
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
    }
  }
};

const validateInput = (
  input: CodexQueueInput
): Result<void, CodexQueueError> => {
  if (!isCodexQueueThreadId(input.threadId)) {
    return Result.err(
      new CodexQueueError(
        'rejected',
        'invalid_thread_id',
        'Codex thread ID must be a UUID'
      )
    );
  }
  if (input.message.length === 0) {
    return Result.err(
      new CodexQueueError(
        'rejected',
        'empty_message',
        'Codex queue message must not be empty'
      )
    );
  }
  if (input.message.includes('\0')) {
    return Result.err(
      new CodexQueueError(
        'rejected',
        'invalid_message',
        'Codex queue message cannot contain a null byte'
      )
    );
  }
  if (!isAbsolute(input.codexPath)) {
    return Result.err(
      new CodexQueueError(
        'unavailable',
        'executable_not_absolute',
        'Codex executable path must be absolute'
      )
    );
  }
  try {
    accessSync(input.codexPath, constants.X_OK);
    if (!statSync(input.codexPath).isFile()) {
      throw new Error('not a file');
    }
  } catch {
    return Result.err(
      new CodexQueueError(
        'unavailable',
        'executable_not_available',
        'Codex executable is not available'
      )
    );
  }
  return Result.ok();
};

/**
 * Codex refuses to queue into a session archived outside Dispatch. That
 * refusal is definite: nothing was queued, so the attempt is rejected rather
 * than left unknown.
 */
const isArchivedRefusal = (
  run: CodexQueueRunResult,
  threadId: string
): boolean => {
  if (run.timedOut || run.exitCode === 0 || run.stderrTruncated) {
    return false;
  }
  const refused = ARCHIVED_REFUSAL.exec(run.stderr)?.[1];
  return refused?.toLowerCase() === threadId.toLowerCase();
};

export const submitCodexQueue = async (
  input: CodexQueueInput,
  runner: CodexQueueCommandRunner = runCodexQueueCommand
): Promise<Result<CodexQueueOutcome, CodexQueueError>> => {
  const valid = validateInput(input);
  if (valid.isErr()) {
    return valid;
  }

  let runResult: CodexQueueRunResult;
  try {
    runResult = await runner({
      argv: [
        input.codexPath,
        'queue',
        '--thread',
        input.threadId,
        '--message',
        input.message,
      ],
      deadlineMs: COMMAND_DEADLINE_MS,
      outputLimitBytes: OUTPUT_LIMIT_BYTES,
    });
  } catch {
    return Result.ok({ status: 'unknown' });
  }

  if (isArchivedRefusal(runResult, input.threadId)) {
    return Result.err(
      new CodexQueueError(
        'rejected',
        'thread_archived',
        'Codex session is archived; run `dispatch unarchive <agent>` (or `codex unarchive <session>`) before sending'
      )
    );
  }

  if (
    runResult.timedOut ||
    runResult.exitCode !== 0 ||
    runResult.stdoutTruncated ||
    runResult.stderrTruncated ||
    runResult.stderr.length > 0
  ) {
    return Result.ok({ status: 'unknown' });
  }

  const receipt = RECEIPT_EXACT.exec(runResult.stdout);
  const queueId = receipt?.[1];
  const receiptThreadId = receipt?.[2];
  if (
    queueId === undefined ||
    receiptThreadId === undefined ||
    receiptThreadId.toLowerCase() !== input.threadId.toLowerCase()
  ) {
    return Result.ok({ status: 'unknown' });
  }

  return Result.ok({
    queueId,
    status: 'accepted_pending',
    threadId: input.threadId,
  });
};
