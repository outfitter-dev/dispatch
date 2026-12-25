import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  validateRemoteHttpUrl,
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
import { waitForAgentLifecycle } from '../src/runtime/event-wait.js';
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
        allowPlaintextRemote: false,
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
        allowPlaintextRemote: false,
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

  test('setup claude keeps a saved token only for the remote it was saved for', () => {
    const root = makeTempDir('dispatch-remote-switch-');
    const env = {
      DISPATCH_CONFIG_DIR: join(root, 'config'),
      HOME: root,
    };
    const mcpPath = join(root, '.mcp.json');
    const setup = (args: readonly string[]) =>
      runCli(['setup', 'claude', ...args], { cwd: root, env });
    const hostA = 'https://host-a.example.test/mcp';
    const hostB = 'https://host-b.example.test/mcp';

    expect(
      setup(['--remote', hostA, '--token', TEST_BEARER_TOKEN]).exitCode
    ).toBe(0);
    const same = setup(['--remote', hostA, '--json']);
    expect(JSON.parse(same.stdout).remoteTokenRequired).toBe(false);
    expect(readDispatchConfig(env).unwrap().remoteToken).toBe(
      TEST_BEARER_TOKEN
    );

    // A token written into the MCP entry belongs to that entry's remote too.
    const registered = JSON.parse(readFileSync(mcpPath, 'utf-8'));
    registered.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME].env = {
      CUSTOM_ENV: 'kept',
      DISPATCH_REMOTE_TOKEN: TEST_BEARER_TOKEN,
    };
    writeFileSync(mcpPath, JSON.stringify(registered), 'utf-8');

    // Either spelling of the option names the same remote.
    registered.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME].args = [
      'channel',
      `--remote=${hostA}`,
    ];
    writeFileSync(mcpPath, JSON.stringify(registered), 'utf-8');
    expect(setup(['--remote', hostA]).exitCode).toBe(0);
    expect(
      detectClaudeChannelRegistration({ cwd: root, env, homeDir: root }).entry
        ?.env
    ).toEqual({
      CUSTOM_ENV: 'kept',
      DISPATCH_REMOTE_TOKEN: TEST_BEARER_TOKEN,
    });

    const preview = setup(['--remote', hostB, '--dry-run']);
    expect(preview.stdout).toContain('needs its own token');
    expect(readDispatchConfig(env).unwrap().remoteToken).toBe(
      TEST_BEARER_TOKEN
    );

    const switched = setup(['--remote', hostB]);
    expect(switched.exitCode).toBe(0);
    expect(switched.stdout).toContain('needs its own token');
    expect(switched.stdout).not.toContain(TEST_BEARER_TOKEN);
    const saved = readDispatchConfig(env).unwrap();
    expect(saved.remoteUrl).toBe(hostB);
    expect(saved.remoteToken).toBeUndefined();
    expect(
      detectClaudeChannelRegistration({ cwd: root, env, homeDir: root }).entry
        ?.env
    ).toEqual({ CUSTOM_ENV: 'kept' });

    // Repeating the setup still says that a token is missing.
    expect(setup(['--remote', hostB]).stdout).toContain('needs its own token');
    const tokenB = 'dispatch-remote-token-for-host-b-0123456789';
    const rotated = setup(['--token', tokenB]);
    expect(rotated.stdout).not.toContain('needs its own token');
    expect(readDispatchConfig(env).unwrap().remoteToken).toBe(tokenB);
  });

  test('setup claude keeps an entry token exactly while the channel uses the same remote', () => {
    const hostA = 'https://host-a.example.test/mcp';
    const hostB = 'https://host-b.example.test/mcp';
    const entryToken = 'dispatch-entry-token-0123456789abcdef';
    const savedToken = 'dispatch-saved-token-0123456789abcdef';
    const resolveAfterSetup = (options: {
      args?: readonly string[];
      entryUrl?: string;
      remoteUrl?: string;
      savedUrl?: string;
    }) => {
      const root = makeTempDir('dispatch-entry-token-');
      const env = { DISPATCH_CONFIG_DIR: join(root, 'config'), HOME: root };
      if (options.savedUrl !== undefined) {
        writeDispatchConfig(
          { remoteToken: savedToken, remoteUrl: options.savedUrl },
          env
        ).unwrap();
      }
      const mcpPath = join(root, '.claude.json');
      const entry = {
        args: ['channel', ...(options.args ?? [])],
        command: 'dispatch',
        env: {
          CUSTOM_ENV: 'kept',
          DISPATCH_REMOTE_TOKEN: entryToken,
          ...(options.entryUrl === undefined
            ? {}
            : { DISPATCH_REMOTE_URL: options.entryUrl }),
        },
      };
      writeFileSync(
        mcpPath,
        JSON.stringify({
          mcpServers: { [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: entry },
        }),
        'utf-8'
      );
      setupClaudeMcpChannel({
        cwd: root,
        env,
        homeDir: root,
        remoteUrl: options.remoteUrl,
        scope: 'user',
      }).unwrap();
      const written = detectClaudeChannelRegistration({
        cwd: root,
        env,
        homeDir: root,
      }).entry;
      expect(written?.env?.CUSTOM_ENV).toBe('kept');
      const channel = parseClaudeChannelArgs([
        '--lifecycle',
        ...(written?.args.slice(1) ?? []),
      ]);
      if ('error' in channel || 'help' in channel) {
        throw new Error('setup wrote channel arguments that do not parse');
      }
      return {
        mode: resolveClaudeChannelMode(channel, {
          ...env,
          ...written?.env,
        }).unwrap(),
        token: written?.env?.DISPATCH_REMOTE_TOKEN,
      };
    };

    // The entry can name its remote in its environment, or rely on the saved one.
    expect(
      resolveAfterSetup({ entryUrl: hostA, remoteUrl: hostA, savedUrl: hostB })
    ).toMatchObject({
      mode: { bearerToken: entryToken, remoteUrl: hostA },
      token: entryToken,
    });
    expect(
      resolveAfterSetup({ remoteUrl: hostA, savedUrl: hostA })
    ).toMatchObject({
      mode: { bearerToken: entryToken, remoteUrl: hostA },
      token: entryToken,
    });
    expect(resolveAfterSetup({ entryUrl: hostA })).toMatchObject({
      mode: { bearerToken: entryToken, remoteUrl: hostA },
      token: entryToken,
    });
    expect(
      resolveAfterSetup({ args: ['--remote', hostA], savedUrl: hostA })
    ).toMatchObject({
      mode: { bearerToken: entryToken, remoteUrl: hostA },
      token: entryToken,
    });

    // Without --remote, the channel goes on to the entry's or the saved remote.
    const toSaved = resolveAfterSetup({
      args: ['--remote', hostA],
      savedUrl: hostB,
    });
    expect(toSaved.token).toBeUndefined();
    expect(toSaved.mode).toMatchObject({
      bearerToken: savedToken,
      remoteUrl: hostB,
    });
    const toLocal = resolveAfterSetup({ args: ['--remote', hostA] });
    expect(toLocal.token).toBeUndefined();
    expect(toLocal.mode.mode).toBe('local_lifecycle');
  });

  test('setup claude keeps an entry token when the shell already names the same remote', () => {
    const hostA = 'https://host-a.example.test/mcp';
    const hostB = 'https://host-b.example.test/mcp';
    const entryToken = 'dispatch-entry-token-0123456789abcdef';
    const tokenAfterSetup = (
      shellUrl: string,
      args: readonly string[],
      remoteUrl?: string
    ) => {
      const root = makeTempDir('dispatch-shell-remote-');
      writeFileSync(
        join(root, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: {
              args: ['channel', ...args],
              command: 'dispatch',
              env: { DISPATCH_REMOTE_TOKEN: entryToken },
            },
          },
        }),
        'utf-8'
      );
      const result = setupClaudeMcpChannel({
        cwd: root,
        env: {
          DISPATCH_CONFIG_DIR: join(root, 'config'),
          DISPATCH_REMOTE_URL: shellUrl,
          HOME: root,
        },
        homeDir: root,
        remoteUrl,
        scope: 'user',
      }).unwrap();
      return {
        required: result.remoteTokenRequired,
        token: result.entry.env?.DISPATCH_REMOTE_TOKEN,
      };
    };

    expect(tokenAfterSetup(hostA, [], hostA)).toEqual({
      required: false,
      token: entryToken,
    });
    expect(tokenAfterSetup(hostA, [], hostB).token).toBeUndefined();
    // Without --remote, the channel goes on to the remote the shell names.
    expect(tokenAfterSetup(hostB, ['--remote', hostA]).token).toBeUndefined();
    // An entry with --local used no remote.
    expect(tokenAfterSetup(hostA, ['--local'], hostA).token).toBeUndefined();
  });

  test('setup claude refuses a remote change that would move the token of the other scope', () => {
    const hostA = 'https://host-a.example.test/mcp';
    const hostB = 'https://host-b.example.test/mcp';
    const entryToken = 'dispatch-entry-token-0123456789abcdef';
    const savedToken = 'dispatch-saved-token-0123456789abcdef';
    interface Setup {
      args?: readonly string[];
      dryRun?: boolean;
      entryEnv?: Readonly<Record<string, string>>;
      linked?: boolean;
      ownConfigDir?: boolean;
      remoteUrl?: string;
      savedUrl?: string;
      scope?: 'local' | 'user';
      shellUrl?: string;
    }
    const setUp = (options: Setup) => {
      const root = makeTempDir('dispatch-other-scope-');
      const workspace = join(root, 'workspace');
      mkdirSync(workspace);
      const env = {
        DISPATCH_CONFIG_DIR: join(root, 'config'),
        HOME: root,
        ...(options.shellUrl === undefined
          ? {}
          : { DISPATCH_REMOTE_URL: options.shellUrl }),
      };
      if (options.savedUrl !== undefined) {
        writeDispatchConfig({ remoteUrl: options.savedUrl }, env).unwrap();
      }
      const scope = options.scope ?? 'local';
      const [otherPath, targetPath] =
        scope === 'local'
          ? [join(root, '.claude.json'), join(workspace, '.mcp.json')]
          : [join(workspace, '.mcp.json'), join(root, '.claude.json')];
      const filePath = options.linked ? join(root, 'linked.json') : otherPath;
      const before = JSON.stringify({
        mcpServers: {
          [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: {
            args: ['channel', ...(options.args ?? [])],
            command: 'dispatch',
            env: {
              ...(options.entryEnv ?? { DISPATCH_REMOTE_TOKEN: entryToken }),
              ...(options.ownConfigDir
                ? { DISPATCH_CONFIG_DIR: join(root, 'own-config') }
                : {}),
            },
          },
          other: { command: 'other' },
        },
        theme: 'dark',
      });
      writeFileSync(filePath, before, { encoding: 'utf-8', mode: 0o600 });
      if (options.linked) {
        symlinkSync(filePath, otherPath);
      }
      const result = setupClaudeMcpChannel({
        cwd: workspace,
        dryRun: options.dryRun,
        env,
        homeDir: root,
        remoteToken: savedToken,
        remoteUrl: options.remoteUrl ?? hostB,
        scope,
      });
      return {
        otherPath,
        otherScope: scope === 'local' ? 'user' : 'local',
        result,
        savedUrl: readDispatchConfig(env).unwrap().remoteUrl,
        targetWritten: existsSync(targetPath),
        unchanged: readFileSync(otherPath, 'utf-8') === before,
      };
    };

    // An entry with a token that names no remote would follow the new one.
    const refused: readonly Setup[] = [
      { savedUrl: hostA },
      { savedUrl: hostA, scope: 'user' },
      {
        args: ['--token', entryToken],
        entryEnv: { CUSTOM_ENV: 'kept' },
        savedUrl: hostA,
      },
      { dryRun: true, savedUrl: hostA },
      { linked: true, savedUrl: hostA },
      { savedUrl: hostA, shellUrl: hostA },
      // With no remote before, the token had none to go to.
      {},
      { args: ['--token', entryToken] },
    ];
    for (const options of refused) {
      const outcome = setUp(options);
      expect(outcome.result.isErr()).toBe(true);
      const message = outcome.result.isErr()
        ? outcome.result.error.message
        : '';
      expect(message).toContain(outcome.otherPath);
      expect(message).toContain(
        `dispatch setup claude --scope ${outcome.otherScope} --remote`
      );
      expect(message).toContain('remove');
      expect(message).not.toContain(entryToken);
      // Nothing is written anywhere, in either scope or in the saved config.
      expect(outcome.unchanged).toBe(true);
      expect(outcome.targetWritten).toBe(false);
      expect(outcome.savedUrl).toBe(options.savedUrl);
    }

    // Setup goes ahead, and leaves the other scope alone, when its entry's
    // token stays with the same remote.
    const unaffected: readonly Setup[] = [
      { remoteUrl: hostA },
      { args: ['--remote', hostA] },
      { args: ['--local'] },
      {
        entryEnv: {
          DISPATCH_REMOTE_TOKEN: entryToken,
          DISPATCH_REMOTE_URL: hostA,
        },
      },
      { entryEnv: { CUSTOM_ENV: 'kept' } },
      // The entry reads its saved remote from a config of its own.
      { ownConfigDir: true },
      // The shell already sent the entry to the remote being saved.
      { shellUrl: hostB },
    ];
    for (const options of unaffected) {
      const same = setUp({ savedUrl: hostA, ...options });
      expect(same.result.isOk()).toBe(true);
      expect(same.unchanged).toBe(true);
      expect(same.targetWritten).toBe(true);
      expect(same.savedUrl).toBe(options.remoteUrl ?? hostB);
      expect(same.result.unwrap()).not.toHaveProperty('otherEntry');
    }
  });

  test('dispatch new claude --remote keeps the token of an entry that relies on the same remote', () => {
    const hostA = 'https://host-a.example.test/mcp';
    const hostB = 'https://host-b.example.test/mcp';
    const entryToken = 'dispatch-entry-token-0123456789abcdef';
    const launchToken = (options: { savedUrl?: string; shellUrl?: string }) => {
      const root = makeTempDir('dispatch-new-saved-remote-');
      const env = {
        DISPATCH_CONFIG_DIR: join(root, 'config'),
        HOME: root,
        ...(options.shellUrl === undefined
          ? {}
          : { DISPATCH_REMOTE_URL: options.shellUrl }),
      };
      if (options.savedUrl !== undefined) {
        writeDispatchConfig({ remoteUrl: options.savedUrl }, env).unwrap();
      }
      writeFileSync(
        join(root, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: {
              args: ['channel'],
              command: 'dispatch',
              env: { DISPATCH_REMOTE_TOKEN: entryToken },
            },
          },
        }),
        'utf-8'
      );
      const parsed = parseNewArgs(
        ['claude', '--remote', hostA, '--no-send'],
        root
      );
      if ('error' in parsed || 'help' in parsed) {
        throw new Error('launch arguments did not parse');
      }
      let token: string | undefined;
      launchNewClaude(parsed, env, {
        claudeBin: '/usr/bin/true',
        homeDir: root,
        spawnSync: (cmd) => {
          const path = cmd[cmd.indexOf('--mcp-config') + 1] ?? '';
          const { mcpServers } = JSON.parse(readFileSync(path, 'utf-8'));
          token =
            mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME].env
              ?.DISPATCH_REMOTE_TOKEN;
          return { exitCode: 0 };
        },
      });
      return token;
    };

    expect(launchToken({ savedUrl: hostA })).toBe(entryToken);
    expect(launchToken({ shellUrl: hostA })).toBe(entryToken);
    expect(launchToken({ savedUrl: hostB })).toBeUndefined();
    expect(launchToken({ savedUrl: hostA, shellUrl: hostB })).toBeUndefined();
  });

  test('dispatch new claude builds launch overrides from its own command and user settings', () => {
    const root = makeTempDir('dispatch-new-entry-');
    const workspace = join(root, 'workspace');
    const home = join(root, 'home');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(home, { recursive: true });
    const env = { DISPATCH_CONFIG_DIR: join(root, 'config'), HOME: home };
    const writeEntry = (path: string, entry: Record<string, unknown>) =>
      writeFileSync(
        path,
        JSON.stringify({
          mcpServers: { [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: entry },
        }),
        'utf-8'
      );
    const launch = (...flags: string[]): unknown => {
      const parsed = parseNewArgs(
        ['claude', '--cwd', workspace, ...flags],
        workspace
      );
      if (!('provider' in parsed)) {
        throw new Error('expected launch options');
      }
      let entry: unknown;
      launchNewClaude(parsed, env, {
        claudeBin: '/usr/local/bin/claude-stub',
        homeDir: home,
        spawnSync: (cmd) => {
          const index = cmd.indexOf('--mcp-config');
          if (index !== -1) {
            const config = JSON.parse(
              readFileSync(cmd[index + 1] ?? '', 'utf-8')
            );
            entry = config.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME];
          }
          return { exitCode: 0 };
        },
      });
      return entry;
    };
    const remote = 'https://mini.example.test/mcp';

    writeEntry(join(workspace, '.mcp.json'), {
      args: ['project-arg', '--remote', 'https://other.example.test/mcp'],
      command: '/project/bin/tool',
      cwd: '/project',
      env: { PROJECT_ENV: 'project' },
    });
    // Without launch flags Claude Code handles the project entry itself.
    expect(launch()).toBeUndefined();
    expect(launch('--observe-only')).toEqual({
      args: ['channel', '--observe-only'],
      command: 'dispatch',
    });
    expect(launch('--remote', remote)).toEqual({
      args: ['channel', '--remote', remote],
      command: 'dispatch',
    });

    // A user-scope entry supplies the command and environment.
    writeEntry(join(home, '.claude.json'), {
      args: ['channel'],
      command: '/user/bin/dispatch',
      env: { USER_ENV: 'user' },
    });
    expect(launch('--observe-only')).toEqual({
      args: ['channel', '--observe-only'],
      command: '/user/bin/dispatch',
      env: { USER_ENV: 'user' },
    });

    // A token in the user entry belongs to the remote that the entry uses.
    const entryToken = 'dispatch-entry-token-0123456789abcdef';
    for (const tokenArgs of [
      ['--token', entryToken],
      [`--token=${entryToken}`],
    ]) {
      const writeUserEntry = (...endpoint: string[]) =>
        writeEntry(join(home, '.claude.json'), {
          args: ['channel', ...endpoint, ...tokenArgs],
          command: '/user/bin/dispatch',
          env: { DISPATCH_REMOTE_TOKEN: entryToken, USER_ENV: 'user' },
        });
      const withoutToken = {
        args: ['channel', '--remote', remote],
        command: '/user/bin/dispatch',
        env: { USER_ENV: 'user' },
      };
      writeUserEntry('--remote', 'https://other.example.test/mcp');
      expect(launch('--remote', remote)).toEqual(withoutToken);
      writeUserEntry();
      expect(launch('--remote', remote)).toEqual(withoutToken);
      // The channel uses the last remote when an entry names several.
      writeUserEntry(
        '--remote',
        'https://mini.example.test:443/mcp',
        '--remote=https://other.example.test/mcp'
      );
      expect(launch('--remote', remote)).toEqual(withoutToken);

      // Another spelling of the same remote keeps it.
      writeUserEntry('--remote', 'https://MINI.example.test:443/mcp');
      expect(launch('--remote', remote)).toEqual({
        args: ['channel', ...tokenArgs, '--remote', remote],
        command: '/user/bin/dispatch',
        env: { DISPATCH_REMOTE_TOKEN: entryToken, USER_ENV: 'user' },
      });
    }
    writeEntry(join(home, '.claude.json'), {
      args: ['channel'],
      command: '/user/bin/dispatch',
      env: { DISPATCH_REMOTE_TOKEN: entryToken, DISPATCH_REMOTE_URL: remote },
    });
    expect(launch('--remote', remote)).toEqual({
      args: ['channel', '--remote', remote],
      command: '/user/bin/dispatch',
      env: { DISPATCH_REMOTE_TOKEN: entryToken, DISPATCH_REMOTE_URL: remote },
    });
    writeEntry(join(home, '.claude.json'), {
      args: ['channel'],
      command: '/user/bin/dispatch',
      env: { USER_ENV: 'user' },
    });

    // The project's remote carries over when it is the saved one.
    writeDispatchConfig(
      { remoteToken: TEST_BEARER_TOKEN, remoteUrl: remote },
      env
    ).unwrap();
    writeEntry(join(workspace, '.mcp.json'), {
      args: ['channel', '--remote', remote],
      command: 'dispatch',
    });
    expect(launch('--observe-only')).toEqual({
      args: ['channel', '--remote', remote, '--observe-only'],
      command: '/user/bin/dispatch',
      env: { USER_ENV: 'user' },
    });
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
    expect(uninitPreview.cwd).toBe(realpathSync(workspace));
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
    expect(initPreview.mcpConfig.path).toBe(
      join(realpathSync(workspace), '.mcp.json')
    );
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

  test('PR #45 regressions: multi-host hook import guard, token rotation & atomic validation, env preservation, observe-only endpoint preservation, and remote token/TLS security', async () => {
    // 1. Multi-host DB with unregistered hook file must NOT import under the oldest host.
    const hookDir = makeTempDir('dispatch-multi-host-hooks-');
    const identity = openIdentityStore(':memory:').unwrap();
    const prevHostId = process.env.DISPATCH_HOST_ID;
    const prevHostName = process.env.DISPATCH_HOST_NAME;
    const prevStationName = process.env.DISPATCH_STATION_NAME;
    delete process.env.DISPATCH_HOST_ID;
    delete process.env.DISPATCH_HOST_NAME;
    delete process.env.DISPATCH_STATION_NAME;
    try {
      const hostA = identity.ensureHost({ name: 'host-alpha' }).unwrap();
      const hostB = identity.ensureHost({ name: 'host-beta' }).unwrap();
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

      const ambiguousWait = await waitForAgentLifecycle(identity, {
        afterEventId: 'obs:0,reply:0',
        hookStateDir: hookDir,
        pollIntervalMs: 10,
        timeoutMs: 30,
        until: ['done'],
      });
      expect(ambiguousWait.isOk()).toBe(true);
      expect(ambiguousWait.unwrap().events).toEqual([]);
      const obsCountBefore = identity
        .databaseConnection()
        .query<{ count: number }, []>(
          'SELECT count(*) AS count FROM observation_events'
        )
        .get()?.count;
      expect(obsCountBefore).toBe(0);

      // Explicitly providing hostB imports the hook file under hostB (not hostA).
      const explicitHostWait = await waitForAgentLifecycle(identity, {
        afterEventId: 'obs:0,reply:0',
        hookStateDir: hookDir,
        hostId: hostB.id,
        pollIntervalMs: 10,
        timeoutMs: 50,
        until: ['done'],
      });
      expect(explicitHostWait.isOk()).toBe(true);
      const events = explicitHostWait.unwrap().events ?? [];
      expect(events).toHaveLength(1);
      expect(events[0]?.hostId).toBe(hostB.id);
      expect(events[0]?.hostId).not.toBe(hostA.id);
    } finally {
      identity.close();
      if (prevHostId !== undefined) {
        process.env.DISPATCH_HOST_ID = prevHostId;
      }
      if (prevHostName !== undefined) {
        process.env.DISPATCH_HOST_NAME = prevHostName;
      }
      if (prevStationName !== undefined) {
        process.env.DISPATCH_STATION_NAME = prevStationName;
      }
    }

    // 2 & 3. Token rotation without --remote & atomic validation before touching .mcp.json.
    const root = makeTempDir('dispatch-setup-reg-');
    const workspace = join(root, 'workspace');
    const fakeHome = join(root, 'home');
    const cfgDir = join(root, 'config');
    Bun.spawnSync(['mkdir', '-p', workspace, fakeHome]);
    const env: NodeJS.ProcessEnv = {
      DISPATCH_CONFIG_DIR: cfgDir,
      HOME: fakeHome,
    };

    // --token without remoteUrl in flags or config fails before writing either file (both live & dry-run).
    const noUrlDry = setupClaudeMcpChannel({
      cwd: workspace,
      dryRun: true,
      env,
      homeDir: fakeHome,
      remoteToken: TEST_BEARER_TOKEN,
    });
    expect(noUrlDry.isErr()).toBe(true);
    const noUrlLive = setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      remoteToken: TEST_BEARER_TOKEN,
    });
    expect(noUrlLive.isErr()).toBe(true);
    expect(existsSync(join(workspace, '.mcp.json'))).toBe(false);
    expect(existsSync(resolveDispatchConfigPath(env))).toBe(false);

    // Seed working remote setup first.
    setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      remoteToken: TEST_BEARER_TOKEN,
      remoteUrl: 'https://mini-a.example.test/mcp',
    }).unwrap();
    const workingMcpBefore = readFileSync(
      join(workspace, '.mcp.json'),
      'utf-8'
    );
    const workingCfgBefore = readFileSync(
      resolveDispatchConfigPath(env),
      'utf-8'
    );

    // Short/invalid token must fail WITHOUT modifying either .mcp.json or config.json!
    const badTokenUpdate = setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      observeOnly: true,
      remoteToken: 'too-short',
      remoteUrl: 'https://mini-b.example.test/mcp',
    });
    expect(badTokenUpdate.isErr()).toBe(true);
    expect(readFileSync(join(workspace, '.mcp.json'), 'utf-8')).toBe(
      workingMcpBefore
    );
    expect(readFileSync(resolveDispatchConfigPath(env), 'utf-8')).toBe(
      workingCfgBefore
    );

    // Rotate token without repeating --remote: dry-run leaves files untouched, live updates ONLY config.json!
    const rotatedToken = 'dispatch-rotated-remote-token-fedcba9876543210';
    const rotateDry = setupClaudeMcpChannel({
      cwd: workspace,
      dryRun: true,
      env,
      homeDir: fakeHome,
      remoteToken: rotatedToken,
    }).unwrap();
    expect(rotateDry.written).toBe(false);
    expect(rotateDry.savedRemoteConfig).toBe(false);
    expect(readDispatchConfig(env).unwrap().remoteToken).toBe(
      TEST_BEARER_TOKEN
    );

    const rotateLive = setupClaudeMcpChannel({
      cwd: workspace,
      env,
      homeDir: fakeHome,
      remoteToken: rotatedToken,
    }).unwrap();
    expect(rotateLive.written).toBe(false);
    expect(rotateLive.changed).toBe(false);
    expect(rotateLive.savedRemoteConfig).toBe(true);
    expect(readFileSync(join(workspace, '.mcp.json'), 'utf-8')).toBe(
      workingMcpBefore
    );
    expect(readDispatchConfig(env).unwrap().remoteToken).toBe(rotatedToken);
    expect(readDispatchConfig(env).unwrap().remoteUrl).toBe(
      'https://mini-a.example.test/mcp'
    );

    // 4. Preserve unrelated fields (such as env) on an existing dispatch-channel entry.
    const mcpPath = join(workspace, '.mcp.json');
    writeFileSync(
      mcpPath,
      JSON.stringify(
        {
          mcpServers: {
            [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: {
              args: ['channel', '--remote', 'https://mini-a.example.test/mcp'],
              command: '/custom/bin/dispatch',
              env: { DISPATCH_REMOTE_TOKEN: 'inline-env-token-preserved' },
            },
          },
        },
        null,
        2
      ),
      'utf-8'
    );
    const idempotentWithEnv = setupClaudeMcpChannel({
      command: '/custom/bin/dispatch',
      cwd: workspace,
      env,
      homeDir: fakeHome,
      remoteUrl: 'https://mini-a.example.test/mcp',
    }).unwrap();
    expect(idempotentWithEnv.changed).toBe(false);
    expect(idempotentWithEnv.written).toBe(false);
    expect(
      (
        JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
          mcpServers: Record<string, { env?: Record<string, string> }>;
        }
      ).mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]?.env
    ).toEqual({ DISPATCH_REMOTE_TOKEN: 'inline-env-token-preserved' });

    const updatedWithEnv = setupClaudeMcpChannel({
      command: '/custom/bin/dispatch',
      cwd: workspace,
      env,
      homeDir: fakeHome,
      observeOnly: true,
      remoteUrl: 'https://mini-a.example.test/mcp',
    }).unwrap();
    expect(updatedWithEnv.written).toBe(true);
    expect(
      (
        JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
          mcpServers: Record<
            string,
            { args: string[]; command: string; env?: Record<string, string> }
          >;
        }
      ).mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]
    ).toEqual({
      args: [
        'channel',
        '--remote',
        'https://mini-a.example.test/mcp',
        '--observe-only',
      ],
      command: '/custom/bin/dispatch',
      env: { DISPATCH_REMOTE_TOKEN: 'inline-env-token-preserved' },
    });

    // 5. `dispatch new claude --observe-only` keeps the saved Mini A endpoint of the project entry even when DISPATCH_REMOTE_URL=Mini B.
    writeFileSync(
      mcpPath,
      JSON.stringify(
        {
          mcpServers: {
            [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: {
              args: ['channel', '--remote', 'https://mini-a.example.test/mcp'],
              command: '/custom/bin/dispatch',
              env: { CUSTOM_ENV: 'mini-a-only' },
            },
          },
        },
        null,
        2
      ),
      'utf-8'
    );
    const parsedObserve = parseNewArgs(
      ['claude', '--cwd', workspace, '--observe-only'],
      workspace
    );
    expect('provider' in parsedObserve).toBe(true);
    if ('provider' in parsedObserve) {
      let capturedEphemeral = '';
      const exitCode = launchNewClaude(
        parsedObserve,
        {
          ...env,
          DISPATCH_REMOTE_URL: 'https://mini-b.example.test/mcp',
        },
        {
          claudeBin: '/usr/local/bin/claude-stub',
          homeDir: fakeHome,
          spawnSync: (cmd) => {
            const idx = cmd.indexOf('--mcp-config');
            expect(idx).toBeGreaterThan(-1);
            capturedEphemeral = readFileSync(cmd[idx + 1] ?? '', 'utf-8');
            return { exitCode: 0 };
          },
        }
      );
      expect(exitCode).toBe(0);
      const parsedEphemeral = JSON.parse(capturedEphemeral) as {
        mcpServers: Record<
          string,
          { args: string[]; command: string; env?: Record<string, string> }
        >;
      };
      expect(
        parsedEphemeral.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]
      ).toEqual({
        args: [
          'channel',
          '--remote',
          'https://mini-a.example.test/mcp',
          '--observe-only',
        ],
        command: 'dispatch',
      });
    }

    // 6. SECURITY: Saved remoteToken MUST NOT be sent to a different endpoint.
    const parsedOtherHost = parseClaudeChannelArgs([
      '--lifecycle',
      '--remote',
      'https://attacker.example.test/mcp',
    ]);
    expect('lifecycle' in parsedOtherHost).toBe(true);
    if ('lifecycle' in parsedOtherHost) {
      const denied = resolveClaudeChannelMode(parsedOtherHost, env);
      expect(denied.isErr()).toBe(true);
      if (denied.isErr()) {
        expect(denied.error.message).toContain(
          'Refusing to send saved remoteToken'
        );
      }
    }

    const parsedEnvOtherHost = parseClaudeChannelArgs(['--lifecycle']);
    if ('lifecycle' in parsedEnvOtherHost) {
      const deniedEnv = resolveClaudeChannelMode(parsedEnvOtherHost, {
        ...env,
        DISPATCH_REMOTE_URL: 'https://mini-a.example.test/other-path',
      });
      expect(deniedEnv.isErr()).toBe(true);

      // Exact same origin + pathname reuses saved token cleanly.
      const allowedSame = resolveClaudeChannelMode(parsedEnvOtherHost, {
        ...env,
        DISPATCH_REMOTE_URL: 'https://mini-a.example.test/mcp',
      });
      expect(allowedSame.isOk()).toBe(true);
      if (allowedSame.isOk() && allowedSame.value.mode === 'remote_lifecycle') {
        expect(allowedSame.value.bearerToken).toBe(rotatedToken);
      }
    }

    // 7. SECURITY: Refuse plaintext http:// for non-loopback hosts unless explicitly opted in.
    expect(validateRemoteHttpUrl('http://127.0.0.1:7820/mcp').isOk()).toBe(
      true
    );
    expect(validateRemoteHttpUrl('http://localhost:7820/mcp').isOk()).toBe(
      true
    );
    expect(validateRemoteHttpUrl('http://[::1]:7820/mcp').isOk()).toBe(true);
    expect(validateRemoteHttpUrl('https://mini.example.test/mcp').isOk()).toBe(
      true
    );
    expect(validateRemoteHttpUrl('http://mini.example.test/mcp').isErr()).toBe(
      true
    );
    expect(validateRemoteHttpUrl('http://100.64.0.12:7820/mcp').isErr()).toBe(
      true
    );
    expect(
      validateRemoteHttpUrl('http://100.64.0.12:7820/mcp', true).isOk()
    ).toBe(true);

    const plaintextChannel = createRemoteClaudeLifecycleChannel({
      bearerToken: TEST_BEARER_TOKEN,
      remoteUrl: 'http://mini.example.test/mcp',
    });
    expect(plaintextChannel.isErr()).toBe(true);

    const parsedPlaintextOptIn = parseClaudeChannelArgs([
      '--lifecycle',
      '--remote',
      'http://100.64.0.12:7820/mcp',
      '--token',
      TEST_BEARER_TOKEN,
      '--allow-plaintext-remote',
    ]);
    expect('lifecycle' in parsedPlaintextOptIn).toBe(true);
    if ('lifecycle' in parsedPlaintextOptIn) {
      expect(parsedPlaintextOptIn.allowPlaintextRemote).toBe(true);
      const allowedOptIn = resolveClaudeChannelMode(parsedPlaintextOptIn, env);
      expect(allowedOptIn.isOk()).toBe(true);
    }
  });
});
