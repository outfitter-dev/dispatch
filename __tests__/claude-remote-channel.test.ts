import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerAgent } from '../src/admin/store.js';
import { createClaudeLifecycleChannelShim } from '../src/channel/lifecycle-channel.js';
import type { ClaudeLifecycleChannelNotification } from '../src/channel/lifecycle-channel.js';
import {
  createRemoteClaudeLifecycleChannel,
  parseClaudeChannelArgs,
  REMOTE_EVENT_WAIT_TOOL_NAME,
  resolveClaudeChannelMode,
} from '../src/channel/remote-lifecycle-channel.js';
import {
  readDispatchConfig,
  resolveDispatchConfigPath,
  writeDispatchConfig,
} from '../src/cli/config.js';
import { launchNewClaude, parseNewArgs } from '../src/cli/new.js';
import {
  detectClaudeChannelRegistration,
  DISPATCH_CLAUDE_CHANNEL_SERVER_NAME,
  setupClaudeMcpChannel,
} from '../src/cli/setup-claude.js';
import { appendHookRecord } from '../src/hooks/capture.js';
import { startOperatorMcpHttpServer } from '../src/http/operator-mcp.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliBin = join(repoRoot, 'bin', 'cli.ts');

const TEST_BEARER_TOKEN = 'dispatch-remote-channel-token-0123456789abcdef';
const WORKER_UUID_1 = '018f1f04-95d1-7b31-b90f-fdfb913ad971';
const OPERATOR_UUID = '018f1f04-95d1-7b31-b90f-fdfb913ad972';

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
  options: { cwd?: string; env?: Record<string, string> } = {}
) => {
  const result = Bun.spawnSync([process.execPath, cliBin, ...args], {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
  };
};

const waitUntil = async (
  predicate: () => boolean,
  timeoutMs = 5000
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await Bun.sleep(20);
  }
  return predicate();
};

describe('Remote Claude lifecycle channel, setup claude, and channel-enabled new claude (DIS-162)', () => {
  test('parses dispatch channel --observe-only, --remote, and env/config fallbacks, and wires local observeOnly shim', async () => {
    expect(REMOTE_EVENT_WAIT_TOOL_NAME).toBe('dispatch_next_event_wait');

    // 1. Flag parsing for local --observe-only
    const parsedObserve = parseClaudeChannelArgs([
      '--lifecycle',
      '--observe-only',
    ]);
    expect('lifecycle' in parsedObserve).toBe(true);
    if ('lifecycle' in parsedObserve) {
      expect(parsedObserve.lifecycle).toBe(true);
      expect(parsedObserve.observeOnly).toBe(true);
      const localMode = resolveClaudeChannelMode(parsedObserve, {
        DISPATCH_CONFIG_DIR: makeTempDir('dispatch-chan-empty-'),
      }).unwrap();
      expect(localMode).toEqual({ mode: 'local_lifecycle', observeOnly: true });
    }

    // 2. Fallback resolution from config.json remoteUrl + remoteToken
    const cfgDir = makeTempDir('dispatch-chan-cfg-');
    const cfgEnv: NodeJS.ProcessEnv = { DISPATCH_CONFIG_DIR: cfgDir };
    writeDispatchConfig(
      {
        remoteToken: TEST_BEARER_TOKEN,
        remoteUrl: 'http://127.0.0.1:7820/mcp',
      },
      cfgEnv
    ).unwrap();

    const parsedImplicit = parseClaudeChannelArgs(['--lifecycle']);
    if ('lifecycle' in parsedImplicit) {
      const resolved = resolveClaudeChannelMode(
        parsedImplicit,
        cfgEnv
      ).unwrap();
      expect(resolved).toEqual({
        bearerToken: TEST_BEARER_TOKEN,
        mode: 'remote_lifecycle',
        observeOnly: false,
        remoteUrl: 'http://127.0.0.1:7820/mcp',
      });
    }

    // 3. Env and CLI flags override config.json
    const parsedExplicit = parseClaudeChannelArgs([
      '--lifecycle',
      '--remote',
      'https://mini.example.test/mcp',
      '--observe-only',
    ]);
    if ('lifecycle' in parsedExplicit) {
      const resolved = resolveClaudeChannelMode(parsedExplicit, {
        ...cfgEnv,
        DISPATCH_REMOTE_TOKEN: 'env-token-override-0123456789abcdef',
      }).unwrap();
      expect(resolved).toEqual({
        bearerToken: 'env-token-override-0123456789abcdef',
        mode: 'remote_lifecycle',
        observeOnly: true,
        remoteUrl: 'https://mini.example.test/mcp',
      });
    }

    // 4. Local shim passes observeOnly cleanly and emits notifications/claude/channel
    const hookDir = makeTempDir('dispatch-local-observe-');
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local-obs' }).unwrap();
      const notifications: ClaudeLifecycleChannelNotification[] = [];
      const shim = createClaudeLifecycleChannelShim({
        connect: (factory) => {
          factory();
          return Promise.resolve({ close: () => Promise.resolve() });
        },
        hookStateDir: hookDir,
        hostId: host.id,
        identity,
        notify: (_server, payload) => {
          notifications.push(payload);
          return Promise.resolve();
        },
        observeOnly: true,
        pollIntervalMs: 0,
        startRexEventStream: false,
      });

      expect(shim.observeOnly).toBe(true);
      const shimConnected = await shim.connect();
      expect(shimConnected.isOk()).toBe(true);

      const now = new Date();
      appendHookRecord(
        hookDir,
        {
          captured_at: now.toISOString(),
          hook_event_name: 'Stop',
          schema_version: 1,
          session_id: WORKER_UUID_1,
          source: 'codex',
        },
        now
      );
      await shim.daemon.runTick();
      await shim.stop();

      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.method).toBe('notifications/claude/channel');
      expect(notifications[0]?.params.meta.kind).toBe('session.turn_stopped');
    } finally {
      identity.close();
    }
  });

  test('streams lifecycle events end-to-end from startOperatorMcpHttpServer with Bearer auth and preserves cursor across server restart without duplicates', async () => {
    const dbDir = makeTempDir('dispatch-remote-e2e-');
    const previousHookDir = process.env.DISPATCH_HOOK_STATE_DIR;
    process.env.DISPATCH_HOOK_STATE_DIR = join(dbDir, 'empty-hooks');
    const dbPath = join(dbDir, 'dispatch.sqlite');
    const identity = openIdentityStore(dbPath).unwrap();
    const observations = new ObservationStore(identity);
    const inbox = createInboxStore(identity).unwrap();

    const host = identity.ensureHost({ name: 'mini-remote' }).unwrap();
    const worker = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: WORKER_UUID_1,
      profileKey: 'default',
      provider: 'claude',
    }).unwrap();
    const operator = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: OPERATOR_UUID,
      profileKey: 'dispatch-operator',
      provider: 'codex',
    }).unwrap();

    const nativeKey = {
      hostId: host.id,
      nativeConversationId: WORKER_UUID_1,
      profileKey: 'default',
      provider: 'claude' as const,
    };

    // Seed a pre-existing historical event BEFORE the channel connects so we prove
    // initial connect starts from the current tip and does not replay stale history.
    observations
      .recordNativeObservation({
        envelope: {
          captured_at: '2026-12-09T10:00:00.000Z',
          hook_event_name: 'SessionStart',
          schema_version: 1,
          session_id: WORKER_UUID_1,
          source: 'claude',
        },
        nativeKey,
      })
      .unwrap();

    let server = startOperatorMcpHttpServer({
      bearerToken: TEST_BEARER_TOKEN,
      hostname: '127.0.0.1',
      identity,
      port: 0,
    }).unwrap();
    const boundPort = server.port;

    const notifications: ClaudeLifecycleChannelNotification[] = [];
    let reconnectCount = 0;

    // Wrong bearer token must fail auth on connect.
    const badAuthChannel = createRemoteClaudeLifecycleChannel({
      bearerToken: 'wrong-bearer-token-0123456789abcdef',
      connect: (factory) => {
        factory();
        return Promise.resolve({ close: () => Promise.resolve() });
      },
      remoteUrl: server.mcpUrl,
    }).unwrap();
    const badConnect = await badAuthChannel.connect();
    expect(badConnect.isErr()).toBe(true);
    await badAuthChannel.stop();

    const channel = createRemoteClaudeLifecycleChannel({
      bearerToken: TEST_BEARER_TOKEN,
      connect: (factory) => {
        factory();
        return Promise.resolve({ close: () => Promise.resolve() });
      },
      initialBackoffMs: 25,
      maxBackoffMs: 100,
      notify: (_server, payload) => {
        notifications.push(payload);
        return Promise.resolve();
      },
      observeOnly: true,
      onReconnect: () => {
        reconnectCount += 1;
      },
      pollIntervalMs: 20,
      remoteUrl: server.mcpUrl,
      waitTimeoutMs: 500,
    }).unwrap();

    try {
      expect(channel.observeOnly).toBe(true);
      const connected = await channel.connect();
      expect(connected.isOk()).toBe(true);
      expect(channel.cursor).toBe('obs:1,reply:0');
      expect(notifications).toHaveLength(0);

      // 1. Insert worker approval/blocked + turn_stopped + reply lifecycle events!
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-09T10:01:00.000Z',
            hook_event_name: 'Notification',
            notification_type: 'permission_prompt',
            schema_version: 1,
            session_id: WORKER_UUID_1,
            source: 'claude',
          },
          nativeKey,
        })
        .unwrap();
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-09T10:01:05.000Z',
            hook_event_name: 'Stop',
            schema_version: 1,
            session_id: WORKER_UUID_1,
            source: 'claude',
          },
          nativeKey,
        })
        .unwrap();

      const msg = inbox
        .send({
          activation: 'inbox_only',
          body: 'Report status',
          hostId: host.id,
          idempotencyKey: 'remote-ch-msg-1',
          recipientReference: worker.canonicalConversationId,
          senderActorId: operator.canonicalConversationId,
        })
        .unwrap();
      inbox
        .reply({
          body: 'Ready for review',
          idempotencyKey: 'remote-ch-reply-1',
          messageId: msg.id,
          provenance: { kind: 'native_tool', reference: 'codex:reply-1' },
          recipientActorId: worker.canonicalConversationId,
        })
        .unwrap();

      const gotInitial = await waitUntil(() => notifications.length >= 3, 5000);
      expect(gotInitial).toBe(true);
      expect(notifications.map((n) => n.params.meta.kind)).toEqual([
        'session.blocked',
        'session.turn_stopped',
        'session.replied',
      ]);
      expect(notifications[0]?.method).toBe('notifications/claude/channel');
      expect(notifications[0]?.params.meta.host_id).toBe(host.id);
      expect(notifications[0]?.params.meta.conversation_id).toBe(
        worker.canonicalConversationId
      );
      expect(notifications[2]?.params.meta.correlation_id).toBe(msg.id);

      const cursorBeforeRestart = channel.cursor;
      expect(cursorBeforeRestart).toBe('obs:3,reply:1');

      // 2. Stop the HTTP MCP server to simulate a restart/outage while inserting a new event.
      await server.stop();

      // Wait briefly so the remote channel hits a reconnect failure & enters backoff.
      await waitUntil(() => reconnectCount >= 1, 2000);

      // Insert a SessionEnd event while the HTTP server is down!
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-09T10:02:00.000Z',
            hook_event_name: 'SessionEnd',
            schema_version: 1,
            session_id: WORKER_UUID_1,
            source: 'claude',
          },
          nativeKey,
        })
        .unwrap();

      // Restart the HTTP MCP server on the exact same port backed by the same DB.
      server = startOperatorMcpHttpServer({
        bearerToken: TEST_BEARER_TOKEN,
        hostname: '127.0.0.1',
        identity,
        port: boundPort,
      }).unwrap();

      // Channel must reconnect, resume from cursor 'obs:3,reply:1', emit ONLY session.exited,
      // and produce ZERO duplicate notifications!
      const gotAfterRestart = await waitUntil(
        () => notifications.length >= 4,
        5000
      );
      expect(gotAfterRestart).toBe(true);
      await Bun.sleep(150);

      expect(notifications).toHaveLength(4);
      expect(notifications.map((n) => n.params.meta.kind)).toEqual([
        'session.blocked',
        'session.turn_stopped',
        'session.replied',
        'session.exited',
      ]);
      const uniqueEventIds = new Set(
        notifications.map((n) => n.params.meta.event_id)
      );
      expect(uniqueEventIds.size).toBe(4);
      expect(channel.cursor).toBe('obs:4,reply:1');
    } finally {
      await channel.stop();
      await server.stop();
      identity.close();
      if (previousHookDir === undefined) {
        delete process.env.DISPATCH_HOOK_STATE_DIR;
      } else {
        process.env.DISPATCH_HOOK_STATE_DIR = previousHookDir;
      }
    }
  }, 15_000);

  test('dispatch setup claude supports --scope local/user, --dry-run, idempotent merge, symlink refusal, and zero token leakage', () => {
    const root = makeTempDir('dispatch-setup-claude-');
    const workspace = join(root, 'workspace');
    const fakeHome = join(root, 'home');
    const cfgDir = join(root, 'config');
    Bun.spawnSync(['mkdir', '-p', workspace, fakeHome]);
    const env: NodeJS.ProcessEnv = {
      DISPATCH_CONFIG_DIR: cfgDir,
      HOME: fakeHome,
    };

    // Pre-populate .mcp.json with unrelated keys & another MCP server.
    const localMcpPath = join(workspace, '.mcp.json');
    writeFileSync(
      localMcpPath,
      JSON.stringify(
        {
          customMeta: { keep: true },
          mcpServers: {
            'existing-server': { args: ['serve'], command: 'existing-bin' },
          },
        },
        null,
        2
      ),
      'utf-8'
    );

    // 1. --dry-run previews without modifying .mcp.json or config.json.
    const dryRes = setupClaudeMcpChannel({
      cwd: workspace,
      dryRun: true,
      env,
      homeDir: fakeHome,
      observeOnly: true,
      remoteToken: TEST_BEARER_TOKEN,
      remoteUrl: 'https://mini.example.test/mcp',
      scope: 'local',
    }).unwrap();
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.changed).toBe(true);
    expect(dryRes.written).toBe(false);
    expect(dryRes.savedRemoteConfig).toBe(false);
    expect(readFileSync(localMcpPath, 'utf-8')).not.toContain(
      DISPATCH_CLAUDE_CHANNEL_SERVER_NAME
    );
    expect(existsSync(resolveDispatchConfigPath(env))).toBe(false);

    // 2. Real --scope local merge preserves unrelated keys & existing MCP servers,
    //    stores token ONLY in 0600 dispatch config, never in .mcp.json!
    const localRes = setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      observeOnly: true,
      remoteToken: TEST_BEARER_TOKEN,
      remoteUrl: 'https://mini.example.test/mcp',
      scope: 'local',
    }).unwrap();
    expect(localRes.written).toBe(true);
    expect(localRes.savedRemoteConfig).toBe(true);

    const localRaw = readFileSync(localMcpPath, 'utf-8');
    expect(localRaw).not.toContain(TEST_BEARER_TOKEN);
    const localParsed = JSON.parse(localRaw) as {
      customMeta: { keep: boolean };
      mcpServers: Record<string, { args: string[]; command: string }>;
    };
    expect(localParsed.customMeta).toEqual({ keep: true });
    expect(localParsed.mcpServers['existing-server']).toEqual({
      args: ['serve'],
      command: 'existing-bin',
    });
    expect(localParsed.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]).toEqual(
      {
        args: [
          'channel',
          '--remote',
          'https://mini.example.test/mcp',
          '--observe-only',
        ],
        command: 'dispatch',
      }
    );

    // Dispatch config has remoteUrl + remoteToken with 0600 permissions.
    const cfgMode = statSync(resolveDispatchConfigPath(env)).mode % 0o1000;
    expect(cfgMode).toBe(0o600);
    const savedCfg = readDispatchConfig(env).unwrap();
    expect(savedCfg.remoteUrl).toBe('https://mini.example.test/mcp');
    expect(savedCfg.remoteToken).toBe(TEST_BEARER_TOKEN);

    // 3. Re-running with identical options is strictly idempotent (changed: false, written: false).
    const secondRes = setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      observeOnly: true,
      remoteUrl: 'https://mini.example.test/mcp',
      scope: 'local',
    }).unwrap();
    expect(secondRes.changed).toBe(false);
    expect(secondRes.written).toBe(false);

    // 4. --scope user merges into <home>/.claude.json preserving existing keys.
    const userClaudePath = join(fakeHome, '.claude.json');
    writeFileSync(
      userClaudePath,
      JSON.stringify(
        {
          mcpServers: { other: { args: [], command: 'other-mcp' } },
          numStartups: 42,
        },
        null,
        2
      ),
      'utf-8'
    );
    const cliUser = runCli(['setup', 'claude', '--scope', 'user', '--json'], {
      cwd: workspace,
      env: { DISPATCH_CONFIG_DIR: cfgDir, HOME: fakeHome },
    });
    expect(cliUser.exitCode).toBe(0);
    const cliUserJson = JSON.parse(cliUser.stdout) as {
      scope: string;
      targetPath: string;
      written: boolean;
    };
    expect(cliUserJson.scope).toBe('user');
    expect(cliUserJson.targetPath).toBe(userClaudePath);
    expect(cliUserJson.written).toBe(true);

    const userParsed = JSON.parse(readFileSync(userClaudePath, 'utf-8')) as {
      mcpServers: Record<string, { args: string[]; command: string }>;
      numStartups: number;
    };
    expect(userParsed.numStartups).toBe(42);
    expect(userParsed.mcpServers.other).toEqual({
      args: [],
      command: 'other-mcp',
    });
    expect(userParsed.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]).toEqual({
      args: ['channel'],
      command: 'dispatch',
    });

    // 5. Rejects symlinked .mcp.json and embedded credentials in --remote URL.
    const symWorkspace = join(root, 'sym-workspace');
    Bun.spawnSync(['mkdir', '-p', symWorkspace]);
    const targetFile = join(root, 'real.json');
    writeFileSync(targetFile, '{}', 'utf-8');
    symlinkSync(targetFile, join(symWorkspace, '.mcp.json'));
    const symRes = setupClaudeMcpChannel({
      cwd: symWorkspace,
      env,
      homeDir: fakeHome,
      scope: 'local',
    });
    expect(symRes.isErr()).toBe(true);

    const credUrlRes = setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      remoteUrl: 'https://user:secret@mini.example.test/mcp',
      scope: 'local',
    });
    expect(credUrlRes.isErr()).toBe(true);
  });

  test('dispatch new claude defaults to --channel with auto ephemeral mcp-config, respects existing setup, --no-channel, --remote, and --observe-only', () => {
    const root = makeTempDir('dispatch-new-claude-');
    const workspace = join(root, 'workspace');
    const fakeHome = join(root, 'home');
    const cfgDir = join(root, 'config');
    Bun.spawnSync(['mkdir', '-p', workspace, fakeHome]);
    const env = {
      DISPATCH_CONFIG_DIR: cfgDir,
      HOME: fakeHome,
    };

    // 1. Uninitialized repo: --dry-run --json reports ephemeral mcpConfig + development channel flag.
    const dryUninit = runCli(
      [
        'new',
        'claude',
        '--cwd',
        workspace,
        '--remote',
        'https://mini.example.test/mcp',
        '--observe-only',
        '--dry-run',
        '--json',
      ],
      { cwd: workspace, env }
    );
    expect(dryUninit.exitCode).toBe(0);
    const uninitPreview = JSON.parse(dryUninit.stdout) as {
      args: string[];
      channel: boolean;
      command: string;
      cwd: string;
      initialized: boolean;
      mcpConfig: {
        entry: { args: string[]; command: string };
        ephemeral: boolean;
        source: string;
      };
      observeOnly: boolean;
      remoteUrl: string;
    };
    expect(uninitPreview.channel).toBe(true);
    expect(uninitPreview.command).toBe('claude');
    expect(uninitPreview.cwd).toBe(workspace);
    expect(uninitPreview.initialized).toBe(false);
    expect(uninitPreview.observeOnly).toBe(true);
    expect(uninitPreview.remoteUrl).toBe('https://mini.example.test/mcp');
    expect(uninitPreview.mcpConfig.ephemeral).toBe(true);
    expect(uninitPreview.mcpConfig.source).toBe('ephemeral');
    expect(uninitPreview.mcpConfig.entry).toEqual({
      args: [
        'channel',
        '--remote',
        'https://mini.example.test/mcp',
        '--observe-only',
      ],
      command: 'dispatch',
    });
    expect(uninitPreview.args).toContain('--mcp-config');
    expect(uninitPreview.args).toContain(
      '--dangerously-load-development-channels'
    );
    expect(uninitPreview.args).toContain('server:dispatch-channel');

    // 2. Non-dry-run with injected spawn writes a private ephemeral --mcp-config JSON and cleans it up on exit.
    const parsedLive = parseNewArgs(
      [
        'claude',
        '--cwd',
        workspace,
        '--remote',
        'https://mini.example.test/mcp',
        '--observe-only',
        '--text',
        'Check workers',
      ],
      workspace
    );
    expect('provider' in parsedLive).toBe(true);
    if ('provider' in parsedLive) {
      let capturedCmd: readonly string[] = [];
      let capturedConfigContent = '';
      let capturedConfigPath = '';
      const exitCode = launchNewClaude(parsedLive, env, {
        claudeBin: '/usr/local/bin/claude-stub',
        homeDir: fakeHome,
        spawnSync: (cmd) => {
          capturedCmd = cmd;
          const idx = cmd.indexOf('--mcp-config');
          expect(idx).toBeGreaterThan(-1);
          capturedConfigPath = cmd[idx + 1] ?? '';
          capturedConfigContent = readFileSync(capturedConfigPath, 'utf-8');
          const mode = statSync(capturedConfigPath).mode % 0o1000;
          expect(mode).toBe(0o600);
          return { exitCode: 0 };
        },
      });
      expect(exitCode).toBe(0);
      expect(capturedCmd).toContain('--dangerously-load-development-channels');
      expect(capturedCmd).toContain('server:dispatch-channel');
      expect(capturedCmd.at(-1)).toBe('Check workers');
      const parsedEphemeral = JSON.parse(capturedConfigContent) as {
        mcpServers: Record<string, { args: string[]; command: string }>;
      };
      expect(
        parsedEphemeral.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]
      ).toEqual({
        args: [
          'channel',
          '--remote',
          'https://mini.example.test/mcp',
          '--observe-only',
        ],
        command: 'dispatch',
      });
      // Ephemeral temp config must be cleaned up after claude exits.
      expect(existsSync(capturedConfigPath)).toBe(false);
    }

    // 3. After running setup claude, dispatch new claude detects existing registration and skips ephemeral --mcp-config.
    setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      scope: 'local',
    }).unwrap();
    expect(
      detectClaudeChannelRegistration({ cwd: workspace, homeDir: fakeHome })
        .configured
    ).toBe(true);

    const dryInit = runCli(
      ['new', 'claude', '--cwd', workspace, '--dry-run', '--json'],
      { cwd: workspace, env }
    );
    expect(dryInit.exitCode).toBe(0);
    const initPreview = JSON.parse(dryInit.stdout) as {
      args: string[];
      channel: boolean;
      initialized: boolean;
      mcpConfig: { ephemeral: boolean; path: string; source: string };
    };
    expect(initPreview.channel).toBe(true);
    expect(initPreview.initialized).toBe(true);
    expect(initPreview.mcpConfig.ephemeral).toBe(false);
    expect(initPreview.mcpConfig.source).toBe('existing');
    expect(initPreview.mcpConfig.path).toBe(join(workspace, '.mcp.json'));
    expect(initPreview.args).not.toContain('--mcp-config');
    expect(initPreview.args).toContain(
      '--dangerously-load-development-channels'
    );

    // 4. --no-channel disables channel and omits both flags.
    const dryNoChannel = runCli(
      [
        'new',
        'claude',
        '--cwd',
        workspace,
        '--no-channel',
        '--dry-run',
        '--json',
      ],
      { cwd: workspace, env }
    );
    expect(dryNoChannel.exitCode).toBe(0);
    const noChannelPreview = JSON.parse(dryNoChannel.stdout) as {
      args: string[];
      channel: boolean;
      initialized: boolean;
      mcpConfig: null;
    };
    expect(noChannelPreview.channel).toBe(false);
    expect(noChannelPreview.initialized).toBe(false);
    expect(noChannelPreview.mcpConfig).toBeNull();
    expect(noChannelPreview.args).toEqual([]);
  });
});
