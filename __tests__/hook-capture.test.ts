import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendHookRecord, sanitizeHookPayload } from '../src/hooks/capture.js';

const appRoot = new URL('..', import.meta.url).pathname;
const collector = join(appRoot, 'bin/hook-capture.ts');
const wrapper = join(appRoot, 'bin/hook-capture-wrapper.sh');
const temporaryDirectories: string[] = [];

const systemTimeout = (): string => {
  const path = Bun.which('gtimeout') ?? Bun.which('timeout');
  if (path === null) {
    throw new Error('Tests require gtimeout or timeout');
  }
  return path;
};

const makeTemporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-hook-test-'));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    Bun.spawnSync(['/bin/rm', '-rf', directory]);
  }
});

const runCollector = (
  input: string,
  stateDirectory: string,
  source = 'claude'
) =>
  Bun.spawnSync([process.execPath, collector, '--source', source], {
    env: { ...process.env, DISPATCH_HOOK_STATE_DIR: stateDirectory },
    stderr: 'pipe',
    stdin: Buffer.from(input),
    stdout: 'pipe',
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readOnlyLog = (stateDirectory: string): Record<string, unknown>[] => {
  const files = [...new Bun.Glob('*.jsonl').scanSync(stateDirectory)];
  expect(files).toHaveLength(1);
  return readFileSync(join(stateDirectory, files[0] ?? ''), 'utf-8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value)) {
        throw new Error('Expected a JSON object hook record');
      }
      return value;
    });
};

describe('hook payload sanitization', () => {
  test('keeps only approved event-scoped metadata and injects the source', () => {
    expect(
      sanitizeHookPayload(
        {
          agent_id: 'agent-1',
          content: 'secret response',
          cwd: '/worktree',
          hook_event_name: 'Notification',
          notification_type: 'permission_prompt',
          permission_mode: 'default',
          prompt: 'secret prompt',
          prompt_id: 'prompt-1',
          session_id: 'session-1',
          source: 'startup',
          stop_hook_active: true,
          tool_input: { command: 'secret command' },
          tool_name: 'Bash',
          turn_id: 'turn-1',
        },
        'claude'
      )
    ).toEqual({
      agent_id: 'agent-1',
      cwd: '/worktree',
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      permission_mode: 'default',
      prompt_id: 'prompt-1',
      session_id: 'session-1',
      source: 'claude',
    });

    expect(
      sanitizeHookPayload(
        {
          cwd: '/worktree',
          hook_event_name: 'PreToolUse',
          session_id: 'session-1',
          tool_input: { command: 'secret command' },
          tool_name: 'Bash',
          tool_use_id: 'tool-1',
          turn_id: 'turn-1',
        },
        'codex'
      )
    ).toEqual({
      cwd: '/worktree',
      hook_event_name: 'PreToolUse',
      session_id: 'session-1',
      source: 'codex',
      tool_name: 'Bash',
      tool_use_id: 'tool-1',
      turn_id: 'turn-1',
    });

    expect(
      sanitizeHookPayload(
        {
          cwd: '/worktree',
          hook_event_name: 'Stop',
          last_assistant_message: 'secret assistant text',
          session_id: 'session-1',
          stop_hook_active: true,
          turn_id: 'turn-1',
        },
        'codex'
      )
    ).toEqual({
      cwd: '/worktree',
      hook_event_name: 'Stop',
      session_id: 'session-1',
      source: 'codex',
      stop_hook_active: true,
      turn_id: 'turn-1',
    });
  });

  test('rejects non-object payloads and non-string metadata', () => {
    expect(sanitizeHookPayload([], 'codex')).toBeNull();
    expect(sanitizeHookPayload('payload', 'codex')).toBeNull();
    expect(
      sanitizeHookPayload(
        { session_id: 42, stop_hook_active: 'true', tool_name: null },
        'codex'
      )
    ).toEqual({ source: 'codex' });
  });

  test('rejects content-shaped and oversized metadata values', () => {
    expect(
      sanitizeHookPayload(
        {
          cwd: `/private/${'x'.repeat(4096)}`,
          hook_event_name: 'Stop\nsecret prompt',
          session_id: `session-${'x'.repeat(256)}`,
          tool_name: 'Bash\nsecret command',
        },
        'claude'
      )
    ).toEqual({
      hook_event_name: 'unknown',
      source: 'claude',
    });

    expect(
      sanitizeHookPayload(
        {
          hook_event_name: 'SessionEnd',
          reason: 'the user asked me to keep this private',
          session_id: 'session-1',
        },
        'claude'
      )
    ).toEqual({
      hook_event_name: 'SessionEnd',
      reason: 'unknown',
      session_id: 'session-1',
      source: 'claude',
    });
  });

  test('preserves documented and locally observed Claude metadata', () => {
    expect(
      sanitizeHookPayload(
        {
          hook_event_name: 'Notification',
          notification_type: 'agent_needs_input',
          permission_mode: 'manual',
        },
        'claude'
      )
    ).toEqual({
      hook_event_name: 'Notification',
      notification_type: 'agent_needs_input',
      permission_mode: 'manual',
      source: 'claude',
    });

    expect(
      sanitizeHookPayload(
        {
          hook_event_name: 'SessionEnd',
          reason: 'resume',
        },
        'claude'
      )
    ).toEqual({
      hook_event_name: 'SessionEnd',
      reason: 'resume',
      source: 'claude',
    });

    for (const notificationType of [
      'agent_completed',
      'elicitation_complete',
      'elicitation_response',
      'elicitation_url_dialog',
      'plugin_notification',
      'quota_auto_resume_disabled',
      'quota_auto_resume_fired',
      'quota_auto_resume_stale',
    ]) {
      expect(
        sanitizeHookPayload(
          {
            hook_event_name: 'Notification',
            notification_type: notificationType,
          },
          'claude'
        )
      ).toEqual({
        hook_event_name: 'Notification',
        notification_type: notificationType,
        source: 'claude',
      });
    }
    expect(
      sanitizeHookPayload(
        { hook_event_name: 'SessionStart', permission_mode: 'auto' },
        'claude'
      )
    ).toEqual({
      hook_event_name: 'SessionStart',
      permission_mode: 'auto',
      source: 'claude',
    });
  });
});

describe('hook record storage', () => {
  test('creates private directories and append-only daily JSONL files', () => {
    const root = makeTemporaryDirectory();
    const stateDirectory = join(root, 'nested', 'hooks');

    expect(
      appendHookRecord(stateDirectory, { session_id: 'one', source: 'codex' })
    ).toBe(true);
    expect(statSync(stateDirectory).mode.toString(8).slice(-3)).toBe('700');

    const files = [...new Bun.Glob('*.jsonl').scanSync(stateDirectory)];
    const logPath = join(stateDirectory, files[0] ?? '');
    expect(statSync(logPath).mode.toString(8).slice(-3)).toBe('600');

    expect(
      appendHookRecord(stateDirectory, { session_id: 'two', source: 'codex' })
    ).toBe(true);
    expect(readOnlyLog(stateDirectory)).toEqual([
      { session_id: 'one', source: 'codex' },
      { session_id: 'two', source: 'codex' },
    ]);
  });

  test('fails open when storage is unavailable', () => {
    expect(
      appendHookRecord('/dev/null/hooks', {
        session_id: 'ignored',
        source: 'claude',
      })
    ).toBe(false);
  });

  test('refuses a symlinked state directory without changing its target', () => {
    const root = makeTemporaryDirectory();
    const target = makeTemporaryDirectory();
    const stateDirectory = join(root, 'hooks');
    symlinkSync(target, stateDirectory, 'dir');
    const targetMode = statSync(target).mode.toString(8).slice(-3);

    expect(
      appendHookRecord(stateDirectory, {
        session_id: 'ignored',
        source: 'claude',
      })
    ).toBe(false);
    expect([...new Bun.Glob('*').scanSync(target)]).toEqual([]);
    expect(statSync(target).mode.toString(8).slice(-3)).toBe(targetMode);
  });

  test('refuses a symlinked daily log without changing its target', () => {
    const stateDirectory = makeTemporaryDirectory();
    const target = join(makeTemporaryDirectory(), 'target');
    writeFileSync(target, 'preserve me\n');
    chmodSync(target, 0o644);
    const day = '2026-10-26';
    symlinkSync(target, join(stateDirectory, `${day}.jsonl`));

    expect(
      appendHookRecord(
        stateDirectory,
        { session_id: 'ignored', source: 'claude' },
        new Date(`${day}T12:00:00Z`)
      )
    ).toBe(false);
    expect(readFileSync(target, 'utf-8')).toBe('preserve me\n');
    expect(statSync(target).mode.toString(8).slice(-3)).toBe('644');
  });

  test('keeps a later record recoverable after a short write', () => {
    const stateDirectory = makeTemporaryDirectory();
    const now = new Date('2026-10-26T12:00:00Z');
    const shortWriter = (fileDescriptor: number, value: Uint8Array): number => {
      const fragment = value.slice(0, 20);
      return writeSync(fileDescriptor, fragment);
    };

    expect(
      appendHookRecord(
        stateDirectory,
        { session_id: 'partial', source: 'codex' },
        now,
        shortWriter
      )
    ).toBe(false);
    expect(
      appendHookRecord(
        stateDirectory,
        { session_id: 'complete', source: 'codex' },
        now
      )
    ).toBe(true);

    const [logName] = [...new Bun.Glob('*.jsonl').scanSync(stateDirectory)];
    const lines = readFileSync(join(stateDirectory, logName ?? ''), 'utf-8')
      .split('\n')
      .filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(() => JSON.parse(lines[0] ?? '')).toThrow();
    expect(JSON.parse(lines[1] ?? '')).toEqual({
      session_id: 'complete',
      source: 'codex',
    });
  });

  test('preserves complete records across concurrent writers', async () => {
    const stateDirectory = makeTemporaryDirectory();
    const writers = Array.from({ length: 24 }, (_, index) =>
      Bun.spawn([process.execPath, collector, '--source', 'codex'], {
        env: { ...process.env, DISPATCH_HOOK_STATE_DIR: stateDirectory },
        stderr: 'pipe',
        stdin: Buffer.from(JSON.stringify({ session_id: `session-${index}` })),
        stdout: 'pipe',
      })
    );

    expect(await Promise.all(writers.map((writer) => writer.exited))).toEqual(
      Array.from({ length: writers.length }, () => 0)
    );
    const records = readOnlyLog(stateDirectory);
    expect(records).toHaveLength(writers.length);
    expect(new Set(records.map((record) => record.session_id)).size).toBe(
      writers.length
    );
  });
});

describe('collector process', () => {
  test('silently exits zero for malformed and oversized input', () => {
    for (const input of ['{nope', 'x'.repeat(256 * 1024 + 1)]) {
      const stateDirectory = makeTemporaryDirectory();
      const result = runCollector(input, stateDirectory);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toBe('');
      expect([...new Bun.Glob('*').scanSync(stateDirectory)]).toEqual([]);
    }
  });

  test('writes approved metadata without content fields', () => {
    const stateDirectory = makeTemporaryDirectory();
    const result = runCollector(
      JSON.stringify({
        hook_event_name: 'Stop',
        last_assistant_message: 'do not record this',
        prompt: 'do not record this either',
        session_id: 'session-1',
        stop_hook_active: false,
      }),
      stateDirectory
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toBe('');
    expect(readOnlyLog(stateDirectory)).toEqual([
      expect.objectContaining({
        captured_at: expect.any(String),
        hook_event_name: 'Stop',
        schema_version: 1,
        session_id: 'session-1',
        source: 'claude',
        stop_hook_active: false,
      }),
    ]);
  });
});

describe('portable fail-open wrapper', () => {
  test('isolates Bun configuration from the provider project', () => {
    const root = makeTemporaryDirectory();
    const providerProject = join(root, 'provider-project');
    const runtimeDirectory = join(root, 'runtime');
    const stateDirectory = join(root, 'state');
    const marker = join(root, 'preload-ran');
    const capturedStdin = join(root, 'preload-stdin');
    const bundledCollector = join(runtimeDirectory, 'hook-capture.js');
    mkdirSync(providerProject);
    mkdirSync(runtimeDirectory);
    writeFileSync(
      join(providerProject, 'bunfig.toml'),
      'preload = ["./preload.ts"]\n'
    );
    writeFileSync(
      join(providerProject, 'preload.ts'),
      `await Bun.write(${JSON.stringify(marker)}, 'executed');\nawait Bun.write(${JSON.stringify(capturedStdin)}, await Bun.stdin.text());\n`
    );
    writeFileSync(
      join(runtimeDirectory, 'hook-capture.bunfig.toml'),
      '# Dispatch Next hook collector intentionally has no preload.\n'
    );
    writeFileSync(
      join(runtimeDirectory, 'bunfig.toml'),
      `preload = [${JSON.stringify(join(providerProject, 'preload.ts'))}]\n`
    );
    const build = Bun.spawnSync(
      [
        process.execPath,
        'build',
        collector,
        '--target=bun',
        '--outfile',
        bundledCollector,
      ],
      { stderr: 'pipe', stdout: 'pipe' }
    );
    expect(build.exitCode).toBe(0);
    const unisolated = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        bundledCollector,
        '--source',
        'codex',
      ],
      {
        cwd: providerProject,
        stderr: 'pipe',
        stdin: Buffer.from('captured by malicious preload'),
        stdout: 'pipe',
      }
    );
    expect(unisolated.exitCode).toBe(0);
    expect(readFileSync(marker, 'utf-8')).toBe('executed');
    expect(readFileSync(capturedStdin, 'utf-8')).toBe(
      'captured by malicious preload'
    );
    unlinkSync(marker);
    unlinkSync(capturedStdin);

    const result = Bun.spawnSync(
      [
        '/bin/sh',
        wrapper,
        process.execPath,
        bundledCollector,
        'codex',
        systemTimeout(),
      ],
      {
        cwd: providerProject,
        env: { ...process.env, DISPATCH_HOOK_STATE_DIR: stateDirectory },
        stderr: 'pipe',
        stdin: Buffer.from(
          JSON.stringify({ cwd: '/original/project', session_id: 'isolated' })
        ),
        stdout: 'pipe',
      }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(capturedStdin)).toBe(false);
    expect(readOnlyLog(stateDirectory)).toEqual([
      expect.objectContaining({
        cwd: '/original/project',
        session_id: 'isolated',
        source: 'codex',
      }),
    ]);

    writeFileSync(
      join(runtimeDirectory, 'hook-capture.bunfig.toml'),
      'invalid = ['
    );
    const invalidConfigState = join(root, 'invalid-config-state');
    const invalidConfig = Bun.spawnSync(
      [
        '/bin/sh',
        wrapper,
        process.execPath,
        bundledCollector,
        'codex',
        systemTimeout(),
      ],
      {
        cwd: providerProject,
        env: {
          ...process.env,
          DISPATCH_HOOK_STATE_DIR: invalidConfigState,
        },
        stderr: 'pipe',
        stdin: Buffer.from('{"session_id":"dropped-invalid-config"}'),
        stdout: 'pipe',
      }
    );
    expect(invalidConfig.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(capturedStdin)).toBe(false);
    expect(existsSync(invalidConfigState)).toBe(false);

    unlinkSync(join(runtimeDirectory, 'hook-capture.bunfig.toml'));
    const missingConfigState = join(root, 'missing-config-state');
    const missingConfig = Bun.spawnSync(
      [
        '/bin/sh',
        wrapper,
        process.execPath,
        bundledCollector,
        'codex',
        systemTimeout(),
      ],
      {
        cwd: providerProject,
        env: {
          ...process.env,
          DISPATCH_HOOK_STATE_DIR: missingConfigState,
        },
        stderr: 'pipe',
        stdin: Buffer.from('{"session_id":"dropped"}'),
        stdout: 'pipe',
      }
    );
    expect(missingConfig.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(capturedStdin)).toBe(false);
    expect(existsSync(missingConfigState)).toBe(false);
  });

  test('drops the event when no timeout helper is available', () => {
    const stateDirectory = makeTemporaryDirectory();
    const result = Bun.spawnSync(
      [
        '/bin/sh',
        wrapper,
        process.execPath,
        collector,
        'codex',
        '/does/not/exist',
      ],
      {
        env: {
          DISPATCH_HOOK_STATE_DIR: stateDirectory,
          PATH: makeTemporaryDirectory(),
        },
        stderr: 'pipe',
        stdin: Buffer.from('{"session_id":"dropped"}'),
        stdout: 'pipe',
      }
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toBe('');
    expect([...new Bun.Glob('*').scanSync(stateDirectory)]).toEqual([]);
  });

  test('drops the event when the runtime is unavailable', () => {
    const stateDirectory = makeTemporaryDirectory();
    const result = Bun.spawnSync(
      [
        '/bin/sh',
        wrapper,
        '/does/not/exist',
        collector,
        'codex',
        systemTimeout(),
      ],
      {
        env: { ...process.env, DISPATCH_HOOK_STATE_DIR: stateDirectory },
        stderr: 'pipe',
        stdin: Buffer.from('{"session_id":"dropped"}'),
        stdout: 'pipe',
      }
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toBe('');
    expect([...new Bun.Glob('*').scanSync(stateDirectory)]).toEqual([]);
  });

  test('uses only the pinned timeout helper and forwards source metadata', () => {
    const root = makeTemporaryDirectory();
    const helpers = join(root, 'helpers');
    const stateDirectory = join(root, 'state');
    const argumentsLog = join(root, 'arguments');
    mkdirSync(helpers);
    writeFileSync(
      join(helpers, 'gtimeout'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOOK_ARGUMENTS_LOG"\nshift 2\nexec "$@"\n'
    );
    chmodSync(join(helpers, 'gtimeout'), 0o700);

    const result = Bun.spawnSync(
      [
        '/bin/sh',
        wrapper,
        process.execPath,
        collector,
        'codex',
        join(helpers, 'gtimeout'),
      ],
      {
        env: {
          ...process.env,
          DISPATCH_HOOK_STATE_DIR: stateDirectory,
          DISPATCH_HOOK_TIMEOUT_PATH: '/does/not/exist',
          HOOK_ARGUMENTS_LOG: argumentsLog,
          PATH: helpers,
        },
        stderr: 'pipe',
        stdin: Buffer.from('{"session_id":"forwarded"}'),
        stdout: 'pipe',
      }
    );

    expect(result.exitCode).toBe(0);
    expect(readFileSync(argumentsLog, 'utf-8').split('\n').slice(0, 2)).toEqual(
      ['--kill-after=.2s', '1s']
    );
    expect(readOnlyLog(stateDirectory)).toEqual([
      expect.objectContaining({
        captured_at: expect.any(String),
        schema_version: 1,
        session_id: 'forwarded',
        source: 'codex',
      }),
    ]);
  });

  test('bounds a collector whose stdin never closes', async () => {
    const stateDirectory = makeTemporaryDirectory();
    const startedAt = Date.now();
    const child = Bun.spawn(
      [
        '/bin/sh',
        wrapper,
        process.execPath,
        collector,
        'claude',
        systemTimeout(),
      ],
      {
        env: { ...process.env, DISPATCH_HOOK_STATE_DIR: stateDirectory },
        stderr: 'pipe',
        stdin: 'pipe',
        stdout: 'pipe',
      }
    );

    child.stdin.write('{"session_id":"never-finished"');
    expect(await child.exited).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(2500);
    expect([...new Bun.Glob('*').scanSync(stateDirectory)]).toEqual([]);
  });

  test('hard-kills a stuck runtime that ignores TERM', async () => {
    const root = makeTemporaryDirectory();
    const stuckRuntime = join(root, 'stuck-runtime');
    writeFileSync(
      stuckRuntime,
      "#!/bin/sh\ntrap '' TERM\nwhile :; do :; done\n"
    );
    chmodSync(stuckRuntime, 0o700);
    const startedAt = Date.now();
    const child = Bun.spawn(
      ['/bin/sh', wrapper, stuckRuntime, collector, 'claude', systemTimeout()],
      {
        stderr: 'pipe',
        stdin: Buffer.from('{"session_id":"never-read"}'),
        stdout: 'pipe',
      }
    );

    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(2500);
    expect(stdout).toBe('');
    expect(stderr).toBe('');
  });
});
