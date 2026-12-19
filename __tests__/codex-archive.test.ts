import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDefaultProviderArchiveRegistry } from '../src/providers/archive.js';
import type { ProviderArchiveRequest } from '../src/providers/archive.js';
import { createCodexArchiveAdapter } from '../src/providers/codex-archive.js';
import type {
  CodexQueueRunRequest,
  CodexQueueRunResult,
} from '../src/providers/codex-queue.js';

const SESSION_ID = '01a17a2d-2548-76f1-911b-2e25786bd7bf';
const temporaryDirectories: string[] = [];

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-codex-archive-'));
  temporaryDirectories.push(directory);
  return directory;
};

const fakeCodex = (): string => {
  const path = join(temporaryDirectory(), 'codex');
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
};

const request = (
  overrides: Partial<ProviderArchiveRequest> = {}
): ProviderArchiveRequest => ({
  action: 'archive',
  conversationId: 'cv_00000000000000000000000001',
  force: false,
  hostId: 'ho_00000000000000000000000001',
  localHost: true,
  nativeKeys: [{ nativeConversationId: SESSION_ID, profileKey: 'default' }],
  provider: 'codex',
  ...overrides,
});

const completed = (
  overrides: Partial<CodexQueueRunResult> = {}
): CodexQueueRunResult => ({
  exitCode: 0,
  stderr: '',
  stderrTruncated: false,
  stdout: '',
  stdoutTruncated: false,
  timedOut: false,
  ...overrides,
});

const recordingRunner = (result: CodexQueueRunResult) => {
  const requests: CodexQueueRunRequest[] = [];
  const runner = (run: CodexQueueRunRequest) => {
    requests.push(run);
    return Promise.resolve(result);
  };
  return { requests, runner };
};

const writeRollout = (
  codexHome: string,
  directory: string,
  extension = 'jsonl'
): void => {
  const folder = join(codexHome, directory);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, `rollout-2026-12-19T10-00-00-${SESSION_ID}.${extension}`),
    '{}\n'
  );
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('Codex archive adapter', () => {
  test('runs codex archive and unarchive with the exact session argv', async () => {
    const codexPath = fakeCodex();
    const codexHome = temporaryDirectory();
    const { requests, runner } = recordingRunner(completed());
    const adapter = createCodexArchiveAdapter({ codexHome, codexPath, runner });

    expect(await adapter.sync(request())).toEqual({ status: 'synced' });
    expect(await adapter.sync(request({ action: 'unarchive' }))).toEqual({
      status: 'synced',
    });
    expect(requests.map((run) => run.argv)).toEqual([
      [codexPath, 'archive', SESSION_ID],
      [codexPath, 'unarchive', SESSION_ID],
    ]);
    for (const run of requests) {
      expect(run.env).toEqual({ CODEX_HOME: codexHome });
      expect(run.deadlineMs).toBeGreaterThan(0);
      expect(run.deadlineMs).toBeLessThanOrEqual(30_000);
      expect(run.outputLimitBytes).toBeLessThanOrEqual(64 * 1024);
      expect(run.stdin).toBeUndefined();
    }
  });

  test('never runs a destructive or unexpected subcommand', async () => {
    const { requests, runner } = recordingRunner(completed());
    const adapter = createCodexArchiveAdapter({
      codexPath: fakeCodex(),
      runner,
    });
    await adapter.sync(request());
    await adapter.sync(request({ action: 'unarchive' }));
    const subcommands = requests.map((run) => run.argv[1]);
    expect(subcommands).toEqual(['archive', 'unarchive']);
    expect(subcommands).not.toContain('delete');
  });

  test('leaves a remote host unsupported without running Codex', async () => {
    const { requests, runner } = recordingRunner(completed());
    const adapter = createCodexArchiveAdapter({
      codexPath: fakeCodex(),
      runner,
    });
    expect(await adapter.sync(request({ localHost: false }))).toEqual({
      reason: 'Codex archive runs only on the host that owns the session',
      status: 'unsupported',
    });
    expect(requests).toHaveLength(0);
  });

  test('leaves an unknown local host pending so it can be retried once configured', async () => {
    const { requests, runner } = recordingRunner(completed());
    const adapter = createCodexArchiveAdapter({
      codexPath: fakeCodex(),
      runner,
    });
    expect(await adapter.sync(request({ localHost: null }))).toEqual({
      reason:
        'Local host could not be determined; set DISPATCH_HOST_ID or DISPATCH_HOST_NAME and retry',
      status: 'pending',
    });
    expect(requests).toHaveLength(0);
  });

  test('leaves an unmapped profile unsupported', async () => {
    const { requests, runner } = recordingRunner(completed());
    const adapter = createCodexArchiveAdapter({
      codexPath: fakeCodex(),
      runner,
    });
    const outcome = await adapter.sync(
      request({
        nativeKeys: [
          { nativeConversationId: SESSION_ID, profileKey: 'default' },
          { nativeConversationId: SESSION_ID, profileKey: 'work' },
        ],
      })
    );
    expect(outcome).toEqual({
      reason: 'Codex profile work has no archive mapping',
      status: 'unsupported',
    });
    expect(requests).toHaveLength(0);
  });

  test('refuses a session id that is not a UUID before spawning', async () => {
    const { requests, runner } = recordingRunner(completed());
    const adapter = createCodexArchiveAdapter({
      codexPath: fakeCodex(),
      runner,
    });
    const outcome = await adapter.sync(
      request({
        nativeKeys: [{ nativeConversationId: '--help', profileKey: 'default' }],
      })
    );
    expect(outcome).toEqual({
      error: 'Codex session id must be a UUID',
      status: 'failed',
    });
    expect(requests).toHaveLength(0);
  });

  test('fails when the Codex executable is unavailable', async () => {
    const { requests, runner } = recordingRunner(completed());
    const adapter = createCodexArchiveAdapter({
      codexPath: join(temporaryDirectory(), 'missing-codex'),
      runner,
    });
    expect(await adapter.sync(request())).toEqual({
      error: 'Codex executable is unavailable',
      status: 'failed',
    });
    expect(requests).toHaveLength(0);
  });

  test('reports a timeout or a runner failure as failed', async () => {
    const timedOut = createCodexArchiveAdapter({
      codexPath: fakeCodex(),
      runner: recordingRunner(completed({ exitCode: 143, timedOut: true }))
        .runner,
    });
    expect(await timedOut.sync(request())).toEqual({
      error: 'codex archive timed out',
      status: 'failed',
    });
    const thrown = createCodexArchiveAdapter({
      codexPath: fakeCodex(),
      runner: () => Promise.reject(new Error('spawn failed')),
    });
    expect(await thrown.sync(request())).toEqual({
      error: 'codex archive could not be run',
      status: 'failed',
    });
  });

  test('treats archiving an already archived session as synced', async () => {
    const codexHome = temporaryDirectory();
    writeRollout(codexHome, 'archived_sessions');
    const adapter = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({
          exitCode: 1,
          stderr: `Error: no rollout found for thread id ${SESSION_ID}\n`,
        })
      ).runner,
    });
    expect(await adapter.sync(request())).toEqual({ status: 'synced' });
  });

  test('finds an already archived rollout that Codex compressed', async () => {
    const codexHome = temporaryDirectory();
    writeRollout(codexHome, 'archived_sessions', 'jsonl.zst');
    const adapter = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({
          exitCode: 1,
          stderr: `Error: no rollout found for thread id ${SESSION_ID}\n`,
        })
      ).runner,
    });
    expect(await adapter.sync(request())).toEqual({ status: 'synced' });
  });

  test('treats unarchiving an active session as synced', async () => {
    const codexHome = temporaryDirectory();
    writeRollout(codexHome, join('sessions', '2026', '12', '19'));
    const adapter = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({
          exitCode: 1,
          stderr: `Error: no archived rollout found for thread id ${SESSION_ID}\n`,
        })
      ).runner,
    });
    expect(await adapter.sync(request({ action: 'unarchive' }))).toEqual({
      status: 'synced',
    });
  });

  test('fails when Codex has no such session in either place', async () => {
    const codexHome = temporaryDirectory();
    const adapter = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({
          exitCode: 1,
          stderr: `Error: no rollout found for thread id ${SESSION_ID}\n`,
        })
      ).runner,
    });
    expect(await adapter.sync(request())).toEqual({
      error: `Codex has no session ${SESSION_ID}`,
      status: 'failed',
    });
    expect(existsSync(join(codexHome, 'archived_sessions'))).toBe(false);
  });

  test('treats a repeat archive as synced whatever Codex prints', async () => {
    const codexHome = temporaryDirectory();
    writeRollout(codexHome, 'archived_sessions');
    const adapter = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({ exitCode: 1, stderr: 'Error: failed to archive session\n' })
      ).runner,
    });
    expect(await adapter.sync(request())).toEqual({ status: 'synced' });
  });

  test('treats a repeat unarchive as synced whatever Codex prints', async () => {
    const codexHome = temporaryDirectory();
    writeRollout(codexHome, join('sessions', '2026', '12', '19'));
    const adapter = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({
          exitCode: 1,
          stderr: 'Error: failed to unarchive session\n',
        })
      ).runner,
    });
    expect(await adapter.sync(request({ action: 'unarchive' }))).toEqual({
      status: 'synced',
    });
  });

  test('does not call a failed archive synced while the live rollout remains', async () => {
    const codexHome = temporaryDirectory();
    writeRollout(codexHome, 'archived_sessions');
    writeRollout(codexHome, join('sessions', '2026', '12', '19'));
    const adapter = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({ exitCode: 1, stderr: 'Error: failed to archive session\n' })
      ).runner,
    });
    expect(await adapter.sync(request())).toEqual({
      error: 'codex archive exited with code 1',
      status: 'failed',
    });
  });

  test('classifies a busy session and keeps stderr out of the outcome', async () => {
    const codexHome = temporaryDirectory();
    writeRollout(codexHome, join('sessions', '2026', '12', '19'));
    const busy = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({
          exitCode: 1,
          stderr: 'thread writer lock is held by pid 42 at /Users/me/.codex\n',
        })
      ).runner,
    });
    expect(await busy.sync(request())).toEqual({
      error: `Codex session ${SESSION_ID} is busy; retry once its turn ends`,
      status: 'failed',
    });
    const other = createCodexArchiveAdapter({
      codexHome,
      codexPath: fakeCodex(),
      runner: recordingRunner(
        completed({ exitCode: 2, stderr: 'token=hunter2 something broke\n' })
      ).runner,
    });
    expect(await other.sync(request())).toEqual({
      error: 'codex archive exited with code 2',
      status: 'failed',
    });
  });

  test('is registered for Codex in the default registry', () => {
    const registry = createDefaultProviderArchiveRegistry({});
    expect(registry.has('codex')).toBe(true);
    expect(registry.has('claude')).toBe(false);
  });
});
