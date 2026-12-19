import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runCodexQueueCommand,
  submitCodexQueue,
} from '../src/providers/codex-queue.js';
import type {
  CodexQueueCommandRunner,
  CodexQueueRunResult,
} from '../src/providers/codex-queue.js';

const THREAD_ID = '01a17a2d-2548-76f1-911b-2e25786bd7bf';
const QUEUE_ID = '01a17a2d-7312-71f2-bb72-407e357b67af';
const descendantPids: number[] = [];
const temporaryDirectories: string[] = [];

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-codex-queue-'));
  temporaryDirectories.push(directory);
  return directory;
};

const writeExecutable = (source: string): string => {
  const path = join(temporaryDirectory(), 'fake codex');
  writeFileSync(path, `#!/usr/bin/env bun\n${source}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
};

const writeShellExecutable = (source: string): string => {
  const path = join(temporaryDirectory(), 'fake codex shell');
  writeFileSync(path, `#!/bin/sh\n${source}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
};

const completedRun = (
  overrides: Partial<CodexQueueRunResult> = {}
): CodexQueueRunResult => ({
  exitCode: 0,
  stderr: '',
  stderrTruncated: false,
  stdout: `Queued message ${QUEUE_ID} for thread ${THREAD_ID}.\n`,
  stdoutTruncated: false,
  timedOut: false,
  ...overrides,
});

afterEach(() => {
  for (const pid of descendantPids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // The owned fixture process may already have exited.
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('submitCodexQueue', () => {
  test('returns accepted_pending only for an exact matching native receipt', async () => {
    const executable = writeExecutable('process.exit(0);');
    const message = 'Reply with the requested marker.';
    let observedArgv: readonly string[] = [];
    const result = await submitCodexQueue(
      {
        codexPath: executable,
        message,
        threadId: THREAD_ID,
      },
      (request) => {
        observedArgv = request.argv;
        return Promise.resolve(completedRun());
      }
    );

    expect(observedArgv).toEqual([
      executable,
      'queue',
      '--thread',
      THREAD_ID,
      '--message',
      message,
    ]);
    expect(result.unwrap()).toEqual({
      queueId: QUEUE_ID,
      status: 'accepted_pending',
      threadId: THREAD_ID,
    });
  });

  test('keeps a mismatched target receipt unknown', async () => {
    const executable = writeExecutable('process.exit(0);');
    const result = await submitCodexQueue(
      {
        codexPath: executable,
        message: 'hello',
        threadId: THREAD_ID,
      },
      () =>
        Promise.resolve(
          completedRun({
            stdout: `Queued message ${QUEUE_ID} for thread 11111111-1111-7111-8111-111111111111.\n`,
          })
        )
    );

    expect(result.unwrap()).toEqual({ status: 'unknown' });
  });

  test('rejects a session Codex reports as archived', async () => {
    const executable = writeExecutable('process.exit(0);');
    const refusal = (threadId: string) =>
      completedRun({
        exitCode: 1,
        stderr: `Error: session ${threadId} is archived. Run 'codex unarchive ${threadId}' to unarchive it first.\n`,
        stdout: '',
      });
    const archived = await submitCodexQueue(
      { codexPath: executable, message: 'hello', threadId: THREAD_ID },
      () => Promise.resolve(refusal(THREAD_ID))
    );
    expect(archived.isErr()).toBe(true);
    if (archived.isErr()) {
      expect(archived.error.kind).toBe('rejected');
      expect(archived.error.reason).toBe('thread_archived');
      expect(archived.error.message).toContain('dispatch unarchive');
    }

    const otherThread = await submitCodexQueue(
      { codexPath: executable, message: 'hello', threadId: THREAD_ID },
      () => Promise.resolve(refusal('11111111-1111-7111-8111-111111111111'))
    );
    expect(otherThread.unwrap()).toEqual({ status: 'unknown' });
  });

  test('rejects an invalid UUID before invoking the runner', async () => {
    const executable = writeExecutable('process.exit(0);');
    let invoked = false;
    const runner: CodexQueueCommandRunner = () => {
      invoked = true;
      return Promise.resolve(completedRun());
    };

    const result = await submitCodexQueue(
      {
        codexPath: executable,
        message: 'hello',
        threadId: 'not-a-uuid',
      },
      runner
    );

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.kind).toBe('rejected');
      expect(result.error.reason).toBe('invalid_thread_id');
    }
    expect(invoked).toBe(false);
  });

  test('reports a missing executable as unavailable before invoking the runner', async () => {
    let invoked = false;
    const runner: CodexQueueCommandRunner = () => {
      invoked = true;
      return Promise.resolve(completedRun());
    };

    const result = await submitCodexQueue(
      {
        codexPath: join(temporaryDirectory(), 'missing-codex'),
        message: 'hello',
        threadId: THREAD_ID,
      },
      runner
    );

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.kind).toBe('unavailable');
      expect(result.error.reason).toBe('executable_not_available');
    }
    expect(invoked).toBe(false);
  });

  test('requires an absolute executable path before invoking the runner', async () => {
    let invoked = false;
    const runner: CodexQueueCommandRunner = () => {
      invoked = true;
      return Promise.resolve(completedRun());
    };

    const result = await submitCodexQueue(
      {
        codexPath: 'codex',
        message: 'hello',
        threadId: THREAD_ID,
      },
      runner
    );

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.kind).toBe('unavailable');
      expect(result.error.reason).toBe('executable_not_absolute');
    }
    expect(invoked).toBe(false);
  });

  test('passes the message as one argv value without a shell', async () => {
    const marker = join(temporaryDirectory(), 'shell-injection-marker');
    const executable = writeExecutable(`
const args = process.argv.slice(2);
const thread = args[args.indexOf('--thread') + 1];
console.log('Queued message ${QUEUE_ID} for thread ' + thread + '.');
`);
    const message = `hello; touch ${marker}; $(touch ${marker})`;

    const result = await submitCodexQueue({
      codexPath: executable,
      message,
      threadId: THREAD_ID,
    });

    expect(result.unwrap().status).toBe('accepted_pending');
    expect(existsSync(marker)).toBe(false);
  });

  test('returns unknown after a runner exception that may follow spawn', async () => {
    const executable = writeExecutable('process.exit(0);');
    const result = await submitCodexQueue(
      {
        codexPath: executable,
        message: 'sensitive prompt',
        threadId: THREAD_ID,
      },
      () => Promise.reject(new Error('sensitive native output'))
    );

    expect(result.unwrap()).toEqual({ status: 'unknown' });
  });

  test.each([
    completedRun({ exitCode: 1, stderr: 'native failure' }),
    completedRun({ timedOut: true }),
    completedRun({ stdoutTruncated: true }),
    completedRun({ stderr: 'unexpected warning' }),
    completedRun({
      stdout: `prefix\nQueued message ${QUEUE_ID} for thread ${THREAD_ID}.\n`,
    }),
  ])('keeps ambiguous native results unknown', async (runResult) => {
    const executable = writeExecutable('process.exit(0);');
    const result = await submitCodexQueue(
      {
        codexPath: executable,
        message: 'hello',
        threadId: THREAD_ID,
      },
      () => Promise.resolve(runResult)
    );

    expect(result.unwrap()).toEqual({ status: 'unknown' });
  });
});

describe('runCodexQueueCommand', () => {
  test('sends body bytes over stdin without putting them in argv', async () => {
    const executable = writeExecutable(`
const input=await Bun.stdin.text();
console.log(JSON.stringify({argv:process.argv.slice(2),input}));
`);
    const result = await runCodexQueueCommand({
      argv: [executable, '-p', '--cloud', 'session_test'],
      deadlineMs: 2000,
      outputLimitBytes: 4096,
      stdin: '--version\n--mcp-config synthetic',
    });
    expect(JSON.parse(result.stdout)).toEqual({
      argv: ['-p', '--cloud', 'session_test'],
      input: '--version\n--mcp-config synthetic',
    });
    expect(result.exitCode).toBe(0);
  });

  test('bounds output while draining an oversized child stream', async () => {
    const executable = writeExecutable(`
await Bun.write(Bun.stdout, 'x'.repeat(200_000));
await Bun.write(Bun.stderr, 'y'.repeat(200_000));
`);

    const result = await runCodexQueueCommand({
      argv: [executable, 'queue', '--thread', THREAD_ID, '--message', 'hello'],
      deadlineMs: 2000,
      outputLimitBytes: 1024,
    });

    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
    expect(
      new TextEncoder().encode(result.stdout).byteLength
    ).toBeLessThanOrEqual(1024);
    expect(
      new TextEncoder().encode(result.stderr).byteLength
    ).toBeLessThanOrEqual(1024);
  });

  test('kills and awaits a stalled child at the deadline', async () => {
    const executable = writeExecutable(`
process.on('SIGTERM', () => {});
setInterval(() => {}, 1_000);
`);
    const startedAt = performance.now();

    const result = await runCodexQueueCommand({
      argv: [executable, 'queue', '--thread', THREAD_ID, '--message', 'hello'],
      deadlineMs: 25,
      outputLimitBytes: 1024,
    });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });

  test('bounds the whole operation when a descendant retains the pipes', async () => {
    const pidPath = join(temporaryDirectory(), 'owned-descendant.pid');
    const executable = writeShellExecutable(`
/bin/sleep 3 &
printf '%s\\n' "$!" > '${pidPath}'
exit 0
`);
    const startedAt = performance.now();

    const result = await runCodexQueueCommand({
      argv: [executable, 'queue', '--thread', THREAD_ID, '--message', 'hello'],
      deadlineMs: 50,
      outputLimitBytes: 1024,
    });
    descendantPids.push(Number.parseInt(readFileSync(pidPath, 'utf-8'), 10));

    expect(result.timedOut).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});
