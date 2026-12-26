import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensureServerConfig,
  readDispatchConfig,
  readServerState,
  resolveDispatchConfigPath,
  writeDispatchConfig,
  writeServerState,
  saveServerHostName,
} from '../src/cli/config.js';
import { runDoctorChecks } from '../src/cli/doctor.js';
import {
  buildCodexStartTrailInput,
  launchNewClaude,
  parseNewArgs,
} from '../src/cli/new.js';
import { stopRunningServer } from '../src/cli/server.js';
import { renderAmberSnippet, renderLaunchdPlist } from '../src/cli/setup.js';
import { discoverLocalRexServer } from '../src/cli/workspace.js';
import { runtimeAgentStart } from '../src/trails/codex-start.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliBin = join(repoRoot, 'bin', 'cli.ts');

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

const runCli = (
  args: readonly string[],
  envOverrides: Record<string, string> = {}
) => {
  const result = Bun.spawnSync([process.execPath, cliBin, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...envOverrides },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
  };
};

describe('Unified dispatch CLI (DIS-161)', () => {
  test('ensureServerConfig generates and persists a 0600 bearer token and rejects symlinked config', () => {
    const dir = makeTempDir('dispatch-cfg-');
    const env: NodeJS.ProcessEnv = {
      DISPATCH_CONFIG_DIR: join(dir, 'config'),
      DISPATCH_STATE_DIR: join(dir, 'state'),
    };

    const first = ensureServerConfig(env, { hostName: 'mini', port: 7899 });
    expect(first.isOk()).toBe(true);
    const cfg1 = first.unwrap();
    expect(cfg1.generatedToken).toBe(true);
    expect(cfg1.bearerToken.length).toBe(64);
    expect(cfg1.hostName).toBe('mini');
    expect(cfg1.port).toBe(7899);

    const mode = statSync(resolveDispatchConfigPath(env)).mode % 0o1000;
    expect(mode).toBe(0o600);

    const second = ensureServerConfig(env);
    expect(second.isOk()).toBe(true);
    expect(second.unwrap().generatedToken).toBe(false);
    expect(second.unwrap().bearerToken).toBe(cfg1.bearerToken);

    const symlinkDir = makeTempDir('dispatch-cfg-symlink-');
    const targetFile = join(symlinkDir, 'target.json');
    writeFileSync(targetFile, '{}', 'utf-8');
    const linkDir = join(symlinkDir, 'cfg');
    Bun.spawnSync(['mkdir', '-p', linkDir]);
    symlinkSync(targetFile, join(linkDir, 'config.json'));
    const symResult = readDispatchConfig({ DISPATCH_CONFIG_DIR: linkDir });
    expect(symResult.isErr()).toBe(true);
  });

  test('a host name for one start is saved only when the start asks for it', () => {
    const dir = makeTempDir('dispatch-host-name-');
    const env: NodeJS.ProcessEnv = {
      DISPATCH_CONFIG_DIR: join(dir, 'config'),
    };
    const start = (hostName?: string, extra: NodeJS.ProcessEnv = {}) =>
      ensureServerConfig({ ...env, ...extra }, { hostName, port: 7899 });

    expect(start('one').unwrap().hostName).toBe('one');
    expect(readDispatchConfig(env).unwrap().hostName).toBeUndefined();
    expect(start('x'.repeat(81)).isErr()).toBe(true);
    saveServerHostName('one', env).unwrap();
    const initial = readDispatchConfig(env).unwrap();
    expect(initial.hostName).toBe('one');
    expect(start('two').unwrap().hostName).toBe('two');
    expect(start().unwrap().hostName).toBe('one');
    saveServerHostName('two', env).unwrap();
    expect(readDispatchConfig(env).unwrap()).toEqual({
      ...initial,
      hostName: 'two',
    });

    // The environment applies to one start and is not saved over the config.
    expect(
      start(undefined, { DISPATCH_HOST_NAME: 'three' }).unwrap().hostName
    ).toBe('three');
    expect(start().unwrap().hostName).toBe('two');
  });

  test('parseNewArgs applies ADR-0015 presets, namePrefix, and Claude channel defaults', () => {
    const presets = {
      reviewer: {
        detached: true,
        mode: 'oneshot' as const,
        namePrefix: '[dispatch] ',
      },
    };
    const codex = parseNewArgs(
      ['codex', '--name', 'audit', '--preset', 'reviewer', '--text', 'Review'],
      '/tmp/work',
      presets
    );
    expect('provider' in codex).toBe(true);
    if ('provider' in codex) {
      expect(codex.provider).toBe('codex');
      expect(codex.name).toBe('[dispatch] audit');
      expect(codex.detached).toBe(true);
      expect(codex.oneshot).toBe(true);
      expect(codex.text).toBe('Review');
    }

    const claudeDefault = parseNewArgs(['claude'], '/tmp/work');
    expect('provider' in claudeDefault && claudeDefault.channel).toBe(true);

    const claudeNoChannel = parseNewArgs(
      ['claude', '--no-channel'],
      '/tmp/work'
    );
    expect('provider' in claudeNoChannel && claudeNoChannel.channel).toBe(
      false
    );
  });

  test('setup helpers render Amber snippet and valid launchd plist', () => {
    expect(renderAmberSnippet()).toContain('outfitter-dev/dispatch');
    const plist = renderLaunchdPlist({
      dispatchBin: '/opt/homebrew/bin/dispatch',
      homeDirectory: '/tmp/home',
      logPath: '/tmp/home/.local/state/dispatch/server.log',
    });
    expect(plist).toContain('dev.outfitter.dispatch.server');
    expect(plist).toContain('<string>/opt/homebrew/bin/dispatch</string>');
    expect(plist).toContain('<string>server</string>');
    expect(plist).toContain('<string>start</string>');
    expect(plist).toContain(
      '/tmp/home/.local/bin:/tmp/home/.bun/bin:/opt/homebrew/bin'
    );
  });

  test('CLI root help, version, doctor, setup dry-run, and flat ADR-0019 overlay verbs work cleanly', async () => {
    const dir = makeTempDir('dispatch-cli-');
    const env = {
      DISPATCH_CONFIG_DIR: join(dir, 'config'),
      DISPATCH_NEXT_DB: join(dir, 'dispatch.sqlite'),
      DISPATCH_STATE_DIR: join(dir, 'state'),
      XDG_STATE_HOME: join(dir, 'xdg-state'),
    };

    const help = runCli(['--help'], env);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('dispatch v');
    expect(help.stdout).toContain('tui');
    expect(help.stdout).toContain('server <cmd>');
    expect(help.stdout).toContain('Flat agent verbs');

    const version = runCli(['--version'], env);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.trim()).toMatch(/^dispatch \d+\.\d+\.\d+/);

    const doctorReport = await runDoctorChecks(env, dir);
    expect(doctorReport.ok).toBe(true);
    expect(
      doctorReport.checks.some(
        (c) => c.name === 'database' && c.status === 'pass'
      )
    ).toBe(true);

    const setupRex = runCli(['setup', 'rex', '--json'], env);
    expect(setupRex.exitCode).toBe(0);
    expect(JSON.parse(setupRex.stdout).snippet).toContain(
      'outfitter-dev/dispatch'
    );

    const setupService = runCli(
      ['setup', 'service', '--dry-run', '--json'],
      env
    );
    expect(setupService.exitCode).toBe(0);
    expect(JSON.parse(setupService.stdout).installed).toBe(false);

    const newClaudeDry = runCli(['new', 'claude', '--dry-run', '--json'], env);
    expect(newClaudeDry.exitCode).toBe(0);
    const preview = JSON.parse(newClaudeDry.stdout);
    expect(preview.channel).toBe(true);
    expect(preview.args).toContain('--dangerously-load-development-channels');

    // Flat Trails overlay verbs resolve cleanly without duplicating logic
    for (const verb of [
      'list',
      'get',
      'send',
      'stop',
      'tail',
      'watch',
      'attach',
      'focus',
    ]) {
      const verbHelp = runCli([verb, '--help'], env);
      expect(verbHelp.exitCode).toBe(0);
    }

    const listResult = runCli(['list'], env);
    expect(listResult.exitCode).toBe(0);
    expect(JSON.parse(listResult.stdout).agents).toEqual([]);
  });

  test('dispatch server start / status / stop works end-to-end with zero manual env vars', async () => {
    const dir = makeTempDir('dispatch-server-');
    const env = {
      DISPATCH_CONFIG_DIR: join(dir, 'config'),
      DISPATCH_NEXT_DB: join(dir, 'dispatch.sqlite'),
      DISPATCH_STATE_DIR: join(dir, 'state'),
      XDG_STATE_HOME: join(dir, 'xdg-state'),
    };
    const port = 18_700 + Math.floor(Math.random() * 1000);
    writeDispatchConfig({ hostName: 'mini-test', port }, env).unwrap();
    chmodSync(resolveDispatchConfigPath(env), 0o600);

    const proc = Bun.spawn(
      [
        process.execPath,
        cliBin,
        'server',
        'start',
        '--port',
        String(port),
        '--json',
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, ...env },
        stderr: 'pipe',
        stdout: 'pipe',
      }
    );

    try {
      const deadline = Date.now() + 8000;
      let running = false;
      while (Date.now() < deadline) {
        const status = runCli(['server', 'status', '--json'], env);
        if (status.exitCode === 0) {
          const parsed = JSON.parse(status.stdout);
          if (parsed.running === true && parsed.healthy === true) {
            expect(parsed.hostName).toBe('mini-test');
            expect(parsed.mcpUrl).toBe(`http://127.0.0.1:${port}/mcp`);
            running = true;
            break;
          }
        }
        await Bun.sleep(100);
      }
      expect(running).toBe(true);

      const stop = runCli(['server', 'stop', '--json'], env);
      expect(stop.exitCode).toBe(0);
      expect(JSON.parse(stop.stdout).stopped).toBe(true);

      const afterStop = runCli(['server', 'status', '--json'], env);
      expect(afterStop.exitCode).toBe(1);
      expect(JSON.parse(afterStop.stdout).running).toBe(false);
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 15_000);

  test('review regressions (DIS-161): local default host, Codex start schema validation, --help non-mutating, and safe stale PID stop', async () => {
    const dir = makeTempDir('dispatch-regressions-');
    const env = {
      DISPATCH_CONFIG_DIR: join(dir, 'config'),
      DISPATCH_NEXT_DB: join(dir, 'dispatch.sqlite'),
      DISPATCH_STATE_DIR: join(dir, 'state'),
      XDG_STATE_HOME: join(dir, 'xdg-state'),
    };

    // Default hostName matches workspace default ('local')
    expect(ensureServerConfig(env).unwrap().hostName).toBe('local');

    // buildCodexStartTrailInput satisfies runtimeAgentStart input schema (includes operatorReference)
    const parsed = parseNewArgs(
      ['codex', '--name', 'rev', '--cwd', '/tmp', '--text', 'Check'],
      '/tmp'
    );
    expect('provider' in parsed).toBe(true);
    if ('provider' in parsed) {
      const trailInput = buildCodexStartTrailInput(
        parsed,
        'ho_0123456789abcdefghjkmnpqrs'
      );
      expect(runtimeAgentStart.input.safeParse(trailInput).success).toBe(true);
    }

    // --help on mutating subcommands never mutates
    const stopHelp = runCli(['server', 'stop', '--help'], env);
    expect(stopHelp.exitCode).toBe(0);
    expect(stopHelp.stdout).toContain('Usage: dispatch server');

    const setupHelp = runCli(['setup', 'codex', '--help'], env);
    expect(setupHelp.exitCode).toBe(0);
    expect(setupHelp.stdout).toContain('Usage: dispatch setup');

    // Stale server.json pointing at an unrelated live PID (current test process!) is never signaled
    writeServerState(
      {
        hostId: 'ho_0123456789abcdefghjkmnpqrs',
        hostName: 'local',
        instanceId: 'stale-nonexistent-instance',
        mcpUrl: 'http://127.0.0.1:1/mcp',
        pid: process.pid,
        startedAt: new Date().toISOString(),
      },
      env
    );
    const stopStale = await stopRunningServer(env);
    expect(stopStale.alreadyStopped).toBe(true);
    expect(stopStale.stopped).toBe(false);
    expect(readServerState(env)).toBeNull();
  });

  test('v0.14.1 field-test regressions: Claude -- separator, symlinked --cwd canonicalization, Rex server discovery, and rex version doctor probe', async () => {
    const dir = makeTempDir('dispatch-v0141-');
    const env = {
      DISPATCH_CONFIG_DIR: join(dir, 'config'),
      DISPATCH_NEXT_DB: join(dir, 'dispatch.sqlite'),
      DISPATCH_STATE_DIR: join(dir, 'state'),
      XDG_STATE_HOME: join(dir, 'xdg-state'),
    };

    // 1. Symlinked --cwd resolves to canonical realpath so macOS /tmp paths pass isCanonicalDirectory()
    const realTarget = join(dir, 'real-work');
    const symlinkPath = join(dir, 'link-work');
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, symlinkPath);
    const parsedSymlink = parseNewArgs(
      ['codex', '--cwd', symlinkPath, '--text', 'Check'],
      dir
    );
    expect('provider' in parsedSymlink).toBe(true);
    if ('provider' in parsedSymlink) {
      expect(parsedSymlink.cwd).toBe(realpathSync(realTarget));
    }

    // 2. Claude `--text` after variadic `--dangerously-load-development-channels` is separated by `--`
    const parsedClaude = parseNewArgs(
      ['claude', '--cwd', realTarget, '--text', 'Reply with: OK'],
      realTarget
    );
    expect('provider' in parsedClaude).toBe(true);
    if ('provider' in parsedClaude) {
      let capturedCmd: readonly string[] = [];
      const exitCode = launchNewClaude(parsedClaude, env, {
        claudeBin: '/usr/local/bin/claude-stub',
        homeDir: dir,
        spawnSync: (cmd) => {
          capturedCmd = cmd;
          return { exitCode: 0 };
        },
      });
      expect(exitCode).toBe(0);
      const chanIdx = capturedCmd.indexOf(
        '--dangerously-load-development-channels'
      );
      expect(chanIdx).toBeGreaterThan(-1);
      expect(capturedCmd[chanIdx + 1]).toBe('server:dispatch-channel');
      expect(capturedCmd[chanIdx + 2]).toBe('--');
      expect(capturedCmd[chanIdx + 3]).toBe('Reply with: OK');
    }

    const claudeDry = runCli(
      [
        'new',
        'claude',
        '--cwd',
        realTarget,
        '--text',
        'Reply with: OK',
        '--dry-run',
        '--json',
      ],
      env
    );
    expect(claudeDry.exitCode).toBe(0);
    const dryArgs = (JSON.parse(claudeDry.stdout) as { args: string[] }).args;
    const dryChanIdx = dryArgs.indexOf(
      '--dangerously-load-development-channels'
    );
    expect(dryArgs.slice(dryChanIdx)).toEqual([
      '--dangerously-load-development-channels',
      'server:dispatch-channel',
      '--',
      'Reply with: OK',
    ]);

    // 3. discoverLocalRexServer honors config > env > whoami probe and rejects non-unix endpoints
    expect(
      discoverLocalRexServer(
        'unix:///tmp/cfg.sock',
        { REX_SERVER: 'unix:///tmp/env.sock' },
        () => 'unix:///tmp/probe.sock'
      )
    ).toBe('unix:///tmp/cfg.sock');
    expect(
      discoverLocalRexServer(
        'https://remote.ts.net',
        { REX_SERVER: 'unix:///tmp/env.sock' },
        () => 'unix:///tmp/probe.sock'
      )
    ).toBe('unix:///tmp/env.sock');
    expect(
      discoverLocalRexServer(
        undefined,
        { REX_SERVER: 'https://remote.ts.net' },
        () => 'unix:///tmp/probe.sock'
      )
    ).toBe('unix:///tmp/probe.sock');
    expect(
      discoverLocalRexServer(undefined, {}, () => 'https://remote.ts.net')
    ).toBeUndefined();

    // 4. dispatch doctor probes `rex version` (never `rex --version`)
    const report = await runDoctorChecks(env, dir);
    const rexCheck = report.checks.find((c) => c.name === 'cli.rex');
    expect(rexCheck).toBeDefined();
    expect(rexCheck?.detail).not.toContain('unknown flag: --version');
  });
});
