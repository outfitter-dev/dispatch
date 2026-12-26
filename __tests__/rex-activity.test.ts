import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { createRexActivityClient } from '../src/runtime/rex-activity-client.js';
import {
  projectRexActivity,
  rexActivityPane,
  projectRexResumeRecord,
} from '../src/runtime/rex-activity.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const rexExecutable = Bun.which('rex');

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 25
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await setTimeout(intervalMs);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
};

const startIsolatedRexServer = async (
  executable: string,
  socketPath: string,
  stateDir: string
): Promise<{ stop: () => Promise<void> }> => {
  const endpoint = `unix://${socketPath}`;
  const proc = Bun.spawn(
    [
      executable,
      'server',
      'run',
      '--listen',
      endpoint,
      '--state-dir',
      stateDir,
      '--restore=false',
      '--config',
      '/dev/null',
    ],
    { stderr: 'ignore', stdin: 'ignore', stdout: 'ignore' }
  );
  await waitFor(() => existsSync(socketPath), 5000, 25);
  return {
    stop: async () => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // Already stopped.
      }
      await Promise.race([proc.exited, setTimeout(3000)]);
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already stopped.
      }
    },
  };
};

const status = (
  state: string,
  pid = 42,
  options: {
    app?: string;
    id?: string;
    kind?: string;
    progress?: number;
  } = {}
) => ({
  app: options.app ?? 'antigravity',
  id: options.id,
  kind: options.kind,
  owner: { pid },
  progress: options.progress,
  state,
  updated_at: '2026-12-08T19:41:46.553Z',
});

const pane = {
  block_id: 'block:synthetic',
  process: { foreground: { name: 'agy.1796413161179977000.old', pid: 42 } },
  process_generation: 'test-start-time',
  records: [status('working', 42, { progress: 65 })],
  window_id: 'window:synthetic',
};

describe('Multi-provider OSC 7501 activity and OSC 7577 resume projection', () => {
  test('maps Rex canonical five states across Antigravity, Codex, and Claude with hierarchical children', () => {
    expect(projectRexActivity(pane)).toEqual({
      attention: null,
      blockId: 'block:synthetic',
      children: [],
      processGeneration: 'test-start-time',
      processPid: 42,
      progress: 65,
      provider: 'antigravity',
      reportedAt: '2026-12-08T19:41:46.553Z',
      resume: null,
      state: 'working',
      windowId: 'window:synthetic',
    });

    for (const kind of ['permission', 'question', 'auth'] as const) {
      expect(
        projectRexActivity({
          ...pane,
          process: { foreground: { name: 'codex', pid: 99 } },
          records: [
            status('blocked', 99, { app: 'codex', kind }),
            status('working', 99, {
              app: 'codex',
              id: 'tests/unit',
              progress: 50,
            }),
          ],
        })
      ).toMatchObject({
        attention: kind,
        children: [
          {
            attention: null,
            id: 'tests/unit',
            progress: 50,
            state: 'working',
          },
        ],
        provider: 'codex',
        state: 'blocked',
      });
    }

    for (const canonical of ['idle', 'working', 'done', 'error'] as const) {
      expect(
        projectRexActivity({
          ...pane,
          process: { foreground: { name: 'claude', pid: 77 } },
          records: [status(canonical, 77, { app: 'claude' })],
        })
      ).toMatchObject({
        attention: null,
        provider: 'claude',
        state: canonical,
      });
    }

    // Wrapped node/python foreground process recognized when root OSC 7501 app matches owner PID.
    expect(
      projectRexActivity({
        ...pane,
        process: { foreground: { name: 'node', pid: 88 } },
        records: [status('done', 88, { app: 'claude-code' })],
      })
    ).toMatchObject({
      provider: 'claude',
      state: 'done',
    });
  });

  test('lists an agent that runs without a window', () => {
    const { window_id: _, ...windowless } = pane;
    expect(projectRexActivity(rexActivityPane.parse(windowless))).toMatchObject(
      { blockId: 'block:synthetic', state: 'working', windowId: null }
    );
  });

  test('gives exit precedence and never uses another process’s retained report', () => {
    expect(
      projectRexActivity({
        ...pane,
        process: { last_exit: { exit_code: 0 } },
        records: [status('idle')],
        reported_process_exited: true,
      })
    ).toMatchObject({
      processGeneration: null,
      processPid: null,
      provider: 'antigravity',
      resume: null,
      state: 'exited',
    });
    expect(
      projectRexActivity({ ...pane, records: [status('blocked', 41)] })
    ).toMatchObject({ reportedAt: null, state: 'unknown' });
    expect(
      projectRexActivity({
        ...pane,
        process: { foreground: { name: 'zsh', pid: 43 } },
        records: [status('idle')],
      })
    ).toBeNull();
    expect(
      projectRexActivity({
        ...pane,
        process: { foreground: { name: 'zsh', pid: 43 } },
        records: [status('idle', 42, { app: 'codex' })],
        reported_process_exited: true,
      })
    ).toMatchObject({
      processPid: null,
      provider: 'codex',
      state: 'exited',
    });
    expect(
      projectRexActivity({
        ...pane,
        process: { last_exit: { exit_code: 0 } },
        records: [status('idle')],
      })
    ).toBeNull();
  });

  test('corroborates OSC 7577 resume records without leaking secret flags or env values and enforces trust rules', () => {
    const nativeUuid = '018f1f04-95d1-7b31-b90f-fdfb913ad650';
    const trusted = projectRexResumeRecord({
      chosen: true,
      command: [
        'codex',
        'resume',
        '--no-alt-screen',
        nativeUuid,
        '--api-key',
        'sk-super-secret-value',
      ],
      cwd: '/tmp/repo',
      env: ['OPENAI_API_KEY=sk-another-secret', 'TERM=xterm-256color'],
      owner: { name: 'codex', pid: 501 },
      program: 'codex',
      reported_at: '2026-12-08T19:42:00.000Z',
      reported_command: ['codex', '--token=secret-reported'],
      rule: 'codex',
      trusted: true,
    });

    const serializedTrusted = JSON.stringify(trusted);
    expect(serializedTrusted).not.toContain('sk-super-secret-value');
    expect(serializedTrusted).not.toContain('sk-another-secret');
    expect(serializedTrusted).not.toContain('secret-reported');
    expect(trusted).toEqual({
      authority: 'trusted_rule',
      chosen: true,
      corroboratedNativeSessionId: nativeUuid,
      cwd: '/tmp/repo',
      envVarNames: ['OPENAI_API_KEY', 'TERM'],
      ownerName: 'codex',
      ownerPid: 501,
      program: 'codex',
      reportedAt: '2026-12-08T19:42:00.000Z',
      rule: 'codex',
      source: 'reported',
      trusted: true,
      untrustedReason: null,
    });

    // Untrusted records are explicitly marked unverified_evidence and never granted relaunch authority.
    const untrusted = projectRexResumeRecord({
      command: ['claude', '--resume', nativeUuid, '--secret-flag=nope'],
      owner: { name: 'claude', pid: 502 },
      program: 'claude',
      reported_at: '2026-12-08T19:42:05.000Z',
      source: 'detected',
      trusted: false,
      untrusted_reason: 'no_rule',
    });
    expect(JSON.stringify(untrusted)).not.toContain('nope');
    expect(untrusted).toMatchObject({
      authority: 'unverified_evidence',
      corroboratedNativeSessionId: nativeUuid,
      rule: null,
      source: 'detected',
      trusted: false,
      untrustedReason: 'no_rule',
    });

    // Only resumes whose owner PID and name match the live foreground process are attached.
    const attached = projectRexActivity({
      block_id: 'block:codex-1',
      process: { foreground: { name: 'codex', pid: 501 } },
      process_generation: 'gen-codex',
      records: [status('working', 501, { app: 'codex', progress: 30 })],
      resume_records: [
        {
          chosen: true,
          command: ['codex', 'resume', nativeUuid],
          owner: { name: 'codex', pid: 501 },
          program: 'codex',
          reported_at: '2026-12-08T19:42:00.000Z',
          trusted: false,
          untrusted_reason: 'no_rule',
        },
      ],
      window_id: 'window:codex-1',
    });
    expect(attached?.resume).toMatchObject({
      authority: 'unverified_evidence',
      corroboratedNativeSessionId: nativeUuid,
      ownerPid: 501,
    });

    // Inline --resume=<uuid> at final argv position and explicit source: 'reported'.
    const inlineResume = projectRexResumeRecord({
      command: ['claude', `--resume=${nativeUuid}`],
      owner: { name: '2.1.332', pid: 503 },
      program: 'claude',
      reported_at: '2026-12-08T19:42:10.000Z',
      source: 'reported',
      trusted: false,
      untrusted_reason: 'no_rule',
    });
    expect(inlineResume).toMatchObject({
      authority: 'unverified_evidence',
      corroboratedNativeSessionId: nativeUuid,
      source: 'reported',
    });

    // Version-named Claude process recognized from its matching OSC 7577 resume record even without root status.
    const versionNamedClaude = projectRexActivity({
      block_id: 'block:claude-ver',
      process: { foreground: { name: '2.1.332', pid: 503 } },
      process_generation: 'gen-claude-ver',
      records: [],
      resume_records: [
        {
          command: ['claude', `--resume=${nativeUuid}`],
          owner: { name: '2.1.332', pid: 503 },
          program: 'claude',
          reported_at: '2026-12-08T19:42:10.000Z',
          source: 'reported',
          trusted: false,
          untrusted_reason: 'no_rule',
        },
      ],
      window_id: 'window:claude-ver',
    });
    expect(versionNamedClaude).toMatchObject({
      provider: 'claude',
      resume: {
        authority: 'unverified_evidence',
        corroboratedNativeSessionId: nativeUuid,
        source: 'reported',
      },
      state: 'unknown',
    });
  });

  test.skipIf(rexExecutable === null)(
    'isolated radio-test integration: reads live multi-provider OSC 7501 status through Rex',
    async () => {
      if (rexExecutable === null) {
        return;
      }
      const tempDir = realpathSync(
        mkdtempSync(join(tmpdir(), 'dispatch-rex-activity-'))
      );
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'state');
      mkdirSync(stateDir, { recursive: true });
      const endpoint = `unix://${socketPath}`;
      const server = await startIsolatedRexServer(
        rexExecutable,
        socketPath,
        stateDir
      );
      const identity = openIdentityStore(':memory:').unwrap();

      try {
        const workspace = ensureRexWorkspace(
          identity,
          {
            name: 'local',
            server: endpoint,
            sessionLabel: 'radio-test',
          },
          createRexWorkspaceClient(endpoint)
        ).unwrap();

        const emitterScript = join(tempDir, 'emit-osc7501.ts');
        writeFileSync(
          emitterScript,
          [
            'process.stdout.write("\\x1b]7501;state=working:app=codex:progress=42\\x1b\\\\");',
            'process.stdout.write("\\x1b]7501;id=child:state=blocked:kind=permission\\x1b\\\\");',
            'await Bun.sleep(30_000);',
          ].join('\n')
        );

        const invoke = createRexInvoker(endpoint);
        const openWindow = () =>
          invoke([
            'do',
            '-e',
            `
          rex.call("session.attach", { session_id = rex.args.sid })
          local res, err = rex.call("session.new_window", {
            session_id = rex.args.sid,
            window_label = "radio-test-osc7501",
            focus = false,
            layout = { block = {
              flavor = "com.superlogical.terminal.shell",
              options = {
                command = rex.args.cmd,
                login = false,
                shell = "none",
                exit = { on_completion = true },
              },
            }},
          })
          if err then error(tostring(err)) end
          return { block_id = res.block_ids[1], window_id = res.window_id }
          `,
            '--args',
            JSON.stringify({
              cmd: [process.execPath, emitterScript],
              sid: workspace.sessionId,
            }),
            '--json',
          ]) as { block_id: string; window_id: string };
        const created = openWindow();

        const activityClient = createRexActivityClient(workspace);
        await waitFor(() => {
          const snapshot = activityClient.activity();
          return (
            snapshot !== null &&
            snapshot.agents.some(
              (row) =>
                row.blockId === created.block_id &&
                row.provider === 'codex' &&
                row.state === 'working' &&
                row.children.length === 1
            )
          );
        }, 5000);

        const finalSnapshot = activityClient.activity();
        const match = finalSnapshot?.agents.find(
          (row) => row.blockId === created.block_id
        );
        expect(match).toMatchObject({
          attention: null,
          blockId: created.block_id,
          children: [
            {
              attention: 'permission',
              id: 'child',
              state: 'blocked',
            },
          ],
          progress: 42,
          provider: 'codex',
          state: 'working',
          windowId: created.window_id,
        });

        const windowless = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          local res, err = rex.call("session.new_block", {
            session_id = rex.args.sid,
            flavor = "com.superlogical.terminal.shell",
            options = {
              command = rex.args.cmd,
              login = false,
              shell = "none",
              exit = { on_completion = true },
            },
          })
          if err then error(tostring(err)) end
          return { block_id = res.block_id }
          `,
          '--args',
          JSON.stringify({
            cmd: [process.execPath, emitterScript],
            sid: workspace.sessionId,
          }),
          '--json',
        ]) as { block_id: string };
        const findWindowless = () =>
          activityClient
            .activity()
            ?.agents.find((row) => row.blockId === windowless.block_id);
        await waitFor(() => findWindowless()?.state === 'working', 5000);
        expect(findWindowless()).toMatchObject({
          processPid: expect.any(Number),
          provider: 'codex',
          windowId: null,
        });
        expect(
          activityClient.jump({
            blockId: windowless.block_id,
            processGeneration: 'any',
            processPid: findWindowless()?.processPid ?? 1,
          })
        ).toBe('windowless');

        // Agents in a window are read first, whatever order Rex lists them in.
        const later = openWindow();
        const order = () =>
          activityClient.activity()?.agents.map((row) => row.blockId) ?? [];
        await waitFor(() => order().includes(later.block_id), 5000);
        expect(order()).toEqual([
          created.block_id,
          later.block_id,
          windowless.block_id,
        ]);
      } finally {
        identity.close();
        await server.stop();
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    20_000
  );
});
