import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';

import { z } from 'zod';

import {
  defaultHookStateDir,
  startWorkerDaemon,
} from '../daemon/worker-daemon.js';
import { createLifecycleWebhookEmitter } from '../events/webhooks.js';
import { startOperatorMcpHttpServer } from '../http/operator-mcp.js';
import type { OperatorMcpHttpServerHandle } from '../http/operator-mcp.js';
import { openIdentityStoreScope } from '../services/identity.js';
import type { IdentityStore } from '../store/identity/store.js';
import {
  ensureServerConfig,
  isPidAlive,
  readDispatchConfig,
  readServerState,
  removeServerState,
  resolveServerLogPath,
  resolveServerStatePath,
  resolveWorkspaceSettings,
  saveServerHostName,
  writeServerState,
} from './config.js';
import type { ServerState } from './config.js';
import { ensureLocalWorkspace } from './workspace.js';
import { readUpdateNotice } from '../versions/inventory.js';

export interface ServerStartOptions {
  bind?: string;
  daemon?: boolean;
  hostName?: string;
  json?: boolean;
  port?: number;
  printToken?: boolean;
  rexServer?: string;
  tunnel?: boolean;
}

const parseCsvList = (raw: string | undefined): string[] | undefined => {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
};

const parseOptionalNonNegativeInt = (
  raw: string | undefined
): number | undefined => {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer, got "${raw}"`);
  }
  return value;
};

const healthAnswerSchema = z.object({
  instanceId: z.string().optional(),
  ok: z.literal(true),
  pid: z.number(),
});

/**
 * What the recorded address says about the recorded process. `unknown` means it
 * gave no usable answer: a busy server looks the same as a stuck one, so callers
 * must not treat it as stopped.
 */
type ServerProbe = 'other' | 'unknown' | 'verified';

type ServerIdentity = Pick<
  ServerState,
  'instanceId' | 'localHealthUrl' | 'mcpUrl' | 'pid'
>;

const isConnectionRefused = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'ECONNREFUSED' || error.code === 'ConnectionRefused');

/**
 * Asks the recorded address for `/health`, without credentials. `node:http` is
 * used because `fetch` follows redirects and sends requests through a
 * configured proxy, and this answer must come from the recorded address.
 *
 * A server that uses TLS records a loopback address for this, because this
 * machine may be unable to verify its certificate. Without that address, an
 * answer that cannot be verified is no answer.
 */
const requestHealth = async (
  healthUrl: URL
): Promise<{ body: string; status: number }> => {
  const signal = AbortSignal.timeout(1500);
  const { promise, reject, resolve } = Promise.withResolvers<IncomingMessage>();
  const request =
    healthUrl.protocol === 'https:'
      ? httpsRequest(healthUrl, { agent: false, signal }, resolve)
      : httpRequest(healthUrl, { agent: false, signal }, resolve);
  request.on('error', reject);
  request.end();
  const response = await promise;
  return { body: await text(response), status: response.statusCode ?? 0 };
};

const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

const probeServerInstance = async (
  state: ServerIdentity
): Promise<ServerProbe> => {
  const address = state.localHealthUrl ?? state.mcpUrl;
  if (address === undefined) {
    return 'unknown';
  }
  try {
    const { body, status } = await requestHealth(new URL('/health', address));
    if (status >= 500) {
      return 'unknown';
    }
    const answer = healthAnswerSchema.safeParse(parseJson(body));
    return status === 200 &&
      answer.success &&
      answer.data.pid === state.pid &&
      (state.instanceId === undefined ||
        answer.data.instanceId === state.instanceId)
      ? 'verified'
      : 'other';
  } catch (error) {
    // Nothing listens there, and a running server always does.
    return isConnectionRefused(error) ? 'other' : 'unknown';
  }
};

export interface ServerStatus {
  healthy: boolean;
  hostId?: string;
  hostName?: string;
  mcpUrl?: string;
  pid?: number;
  /** Absent when the recorded server did not answer; see `state`. */
  running?: boolean;
  staleStateRemoved?: boolean;
  startedAt?: string;
  state: 'running' | 'stopped' | 'unknown';
}

export const getServerStatus = async (
  env: NodeJS.ProcessEnv = process.env
): Promise<ServerStatus> => {
  const recorded = readServerState(env);
  if (recorded === null) {
    return { healthy: false, running: false, state: 'stopped' };
  }
  if (!isPidAlive(recorded.pid)) {
    removeServerState(env);
    return {
      healthy: false,
      running: false,
      staleStateRemoved: true,
      state: 'stopped',
    };
  }
  const probe = await probeServerInstance(recorded);
  const details = {
    healthy: probe === 'verified',
    hostId: recorded.hostId,
    hostName: recorded.hostName,
    mcpUrl: recorded.mcpUrl,
    pid: recorded.pid,
    startedAt: recorded.startedAt,
  };
  if (probe === 'unknown') {
    return { ...details, state: 'unknown' };
  }
  return probe === 'verified'
    ? { ...details, running: true, state: 'running' }
    : { ...details, running: false, state: 'stopped' };
};

const describeUnansweredServer = (
  pid: number | undefined,
  env: NodeJS.ProcessEnv
): string =>
  `Dispatch server (pid=${pid}) is recorded as running but did not answer, so its state is unknown. Try again shortly. If that process is not a Dispatch server, remove ${resolveServerStatePath(env)}.`;

export const stopRunningServer = async (
  env: NodeJS.ProcessEnv = process.env
): Promise<{
  alreadyStopped: boolean;
  pid?: number;
  stopped: boolean;
  unknown?: boolean;
}> => {
  const state = readServerState(env);
  if (state === null) {
    return { alreadyStopped: true, stopped: false };
  }
  if (!isPidAlive(state.pid)) {
    removeServerState(env);
    return { alreadyStopped: true, pid: state.pid, stopped: false };
  }
  // Verify the live process at state.pid actually owns this Dispatch instance
  // before sending SIGTERM, preventing signals to unrelated reused PIDs.
  const probe = await probeServerInstance(state);
  if (probe === 'unknown') {
    return {
      alreadyStopped: false,
      pid: state.pid,
      stopped: false,
      unknown: true,
    };
  }
  if (probe === 'other') {
    removeServerState(env);
    return { alreadyStopped: true, pid: state.pid, stopped: false };
  }
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch {
    if (!isPidAlive(state.pid)) {
      removeServerState(env);
      return { alreadyStopped: true, pid: state.pid, stopped: false };
    }
  }
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    readServerState(env)?.pid === state.pid &&
    isPidAlive(state.pid)
  ) {
    await Bun.sleep(50);
  }
  const stopped =
    readServerState(env)?.pid !== state.pid || !isPidAlive(state.pid);
  if (stopped) {
    if (readServerState(env)?.pid === state.pid) {
      removeServerState(env);
    }
    return { alreadyStopped: false, pid: state.pid, stopped: true };
  }
  return { alreadyStopped: false, pid: state.pid, stopped: false };
};

const spawnDetachedServer = (
  options: ServerStartOptions,
  env: NodeJS.ProcessEnv
): { child: ReturnType<typeof Bun.spawn>; logPath: string } => {
  const logPath = resolveServerLogPath(env);
  mkdirSync(dirname(logPath), { mode: 0o700, recursive: true });
  const cliEntry = join(dirname(import.meta.dir), '..', 'bin', 'cli.ts');
  const args = [process.execPath, cliEntry, 'server', 'start'];
  if (options.hostName !== undefined) {
    args.push('--host-name', options.hostName);
  }
  if (options.bind !== undefined) {
    args.push('--bind', options.bind);
  }
  if (options.port !== undefined) {
    args.push('--port', String(options.port));
  }
  if (options.rexServer !== undefined) {
    args.push('--rex-server', options.rexServer);
  }
  if (options.tunnel === true) {
    args.push('--tunnel');
  }
  const outFd = openSync(logPath, 'a', 0o600);
  const child = Bun.spawn(args, {
    env: { ...env },
    stderr: outFd,
    stdin: 'ignore',
    stdout: outFd,
  });
  child.unref();
  return { child, logPath };
};

const DAEMON_START_TIMEOUT_MS = 15_000;

/** Waits until the detached server answers as itself, exits, or runs out of time. */
const waitForDetachedServer = async (
  child: ReturnType<typeof Bun.spawn>,
  env: NodeJS.ProcessEnv
): Promise<'exited' | 'running' | 'starting'> => {
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return 'exited';
    }
    const state = readServerState(env);
    if (
      state?.pid === child.pid &&
      (await probeServerInstance(state)) === 'verified'
    ) {
      return 'running';
    }
    await Bun.sleep(100);
  }
  return 'starting';
};

const startDetachedServer = async (
  options: ServerStartOptions,
  env: NodeJS.ProcessEnv
): Promise<number> => {
  const cfg = ensureServerConfig(env, {
    bind: options.bind,
    hostName: options.hostName,
    port: options.port,
    rexServer: options.rexServer,
  });
  if (cfg.isErr()) {
    process.stderr.write(`${cfg.error.message}\n`);
    return 1;
  }
  const { child, logPath } = spawnDetachedServer(options, env);
  const outcome = await waitForDetachedServer(child, env);
  const started = outcome === 'running';
  if (options.json === true) {
    process.stdout.write(
      `${JSON.stringify({
        configPath: cfg.value.configPath,
        daemon: true,
        logPath,
        pid: child.pid,
        started,
        ...(outcome === 'exited' ? { exitCode: child.exitCode } : {}),
      })}\n`
    );
  } else if (started) {
    process.stdout.write(
      `Started Dispatch server in background (pid=${child.pid}, log=${logPath}).\n`
    );
    // The detached server refreshes the cache, so this command does not wait
    // for the network.
    const notice = await readUpdateNotice(env, 'cached');
    if (notice !== null) {
      process.stderr.write(`${notice}\n`);
    }
  } else {
    process.stderr.write(
      outcome === 'exited'
        ? `Dispatch server exited before it was ready (exit code ${child.exitCode}). See ${logPath}.\n`
        : `Dispatch server (pid=${child.pid}) has not answered yet. Check \`dispatch server status\` and ${logPath}.\n`
    );
  }
  return started ? 0 : 1;
};

const readTlsConfig = (
  env: NodeJS.ProcessEnv
): { cert: string; key: string } | undefined => {
  const certPath = env.DISPATCH_MCP_TLS_CERT;
  const keyPath = env.DISPATCH_MCP_TLS_KEY;
  if (!certPath || !keyPath) {
    return undefined;
  }
  return {
    cert: readFileSync(certPath, 'utf-8'),
    key: readFileSync(keyPath, 'utf-8'),
  };
};

const createOptionalWebhookEmitter = (
  database: ReturnType<IdentityStore['databaseConnection']>,
  env: NodeJS.ProcessEnv
) => {
  const url = env.DISPATCH_WEBHOOK_URL;
  const secret = env.DISPATCH_WEBHOOK_SECRET;
  if (!url || !secret) {
    return;
  }
  return createLifecycleWebhookEmitter({
    database,
    targets: [
      {
        allowPrivateNetwork: env.DISPATCH_WEBHOOK_ALLOW_PRIVATE === '1',
        secret,
        url,
      },
    ],
  }).unwrap();
};

const maybeStartTunnel = (
  enabled: boolean | undefined,
  port: number,
  rexServer: string | undefined
): ReturnType<typeof Bun.spawn> | null => {
  if (enabled !== true || Bun.which('rex') === null) {
    return null;
  }
  const forwardArgs = ['rex', 'forward', String(port)];
  if (rexServer !== undefined) {
    forwardArgs.push('--server', rexServer);
  }
  return Bun.spawn(forwardArgs, {
    stderr: 'inherit',
    stdin: 'ignore',
    stdout: 'inherit',
  });
};

const writeStartupBanner = (
  options: ServerStartOptions,
  summary: {
    bearerToken?: string;
    configPath: string;
    generatedToken: boolean;
    hostId: string;
    hostName: string;
    mcpUrl: string;
    pid: number;
  }
): void => {
  if (options.json === true) {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return;
  }
  process.stdout.write(
    `Dispatch server started on ${summary.hostName} (${summary.hostId})\n` +
      `  MCP URL: ${summary.mcpUrl}\n` +
      `  Config:  ${summary.configPath}${summary.generatedToken ? ' (generated bearer token)' : ''}\n`
  );
  if (summary.bearerToken !== undefined) {
    process.stdout.write(`  Token:   ${summary.bearerToken}\n`);
  }
};

/** The server is useful without Rex, so a tab problem is only reported. */
const openConfiguredTuiTab = async (
  identity: IdentityStore,
  hostName: string,
  rexServer: string | undefined,
  env: NodeJS.ProcessEnv
): Promise<void> => {
  const loaded = readDispatchConfig(env);
  if (
    loaded.isErr() ||
    resolveWorkspaceSettings(loaded.value).tuiTab !== 'always'
  ) {
    return;
  }
  const ensured = await ensureLocalWorkspace(identity, {
    config: loaded.value,
    env,
    hostName,
    ...(rexServer === undefined ? {} : { rexServer }),
  });
  if (ensured.isErr()) {
    process.stderr.write(
      `Could not open the Dispatch tab in Rex: ${ensured.error.message}\n`
    );
  } else if (ensured.value === null) {
    process.stderr.write(
      'Could not open the Dispatch tab in Rex: it needs a local Rex server at a unix:/// address.\n'
    );
  } else if (ensured.value.dispatchTab === 'unavailable') {
    process.stderr.write('Could not open the Dispatch tab in Rex.\n');
  }
};

/** Refreshes the version cache, and tells an operator at a terminal. */
const noticeUpdates = async (
  options: ServerStartOptions,
  env: NodeJS.ProcessEnv
): Promise<void> => {
  const notice = await readUpdateNotice(env);
  if (notice !== null && options.json !== true && process.stderr.isTTY) {
    process.stderr.write(`${notice}\n`);
  }
};

const startForegroundServer = async (
  options: ServerStartOptions,
  env: NodeJS.ProcessEnv
): Promise<number> => {
  const resolved = ensureServerConfig(env, {
    bind: options.bind,
    hostName: options.hostName,
    port: options.port,
    rexServer: options.rexServer,
  });
  if (resolved.isErr()) {
    process.stderr.write(`${resolved.error.message}\n`);
    return 1;
  }
  const cfg = resolved.value;

  const cwd = process.cwd();
  const opened = await openIdentityStoreScope({ cwd, env });
  if (opened.isErr()) {
    process.stderr.write(
      `Could not open Dispatch identity store: ${opened.error.message}\n`
    );
    return 1;
  }
  const { identity } = opened.value;
  const instanceId = randomUUID();
  let stateOwned = false;
  let mcpServer: OperatorMcpHttpServerHandle | null = null;
  let tunnelProcess: ReturnType<typeof Bun.spawn> | null = null;

  try {
    const ensuredHost = identity.ensureHost({ name: cfg.hostName }).unwrap();
    mcpServer = startOperatorMcpHttpServer({
      allowPlaintextNonLoopback:
        env.DISPATCH_MCP_ALLOW_PLAINTEXT_NON_LOOPBACK === '1' ||
        env.DISPATCH_MCP_ALLOW_PLAINTEXT_NON_LOOPBACK === 'true',
      allowedHosts: parseCsvList(env.DISPATCH_MCP_ALLOWED_HOSTS),
      bearerToken: cfg.bearerToken,
      hostId: ensuredHost.id,
      hostname: cfg.bind,
      identity,
      instanceId,
      port: cfg.port,
      tls: readTlsConfig(env),
      usageEnv: env,
    }).unwrap();

    const approvedList = parseCsvList(env.DISPATCH_AUTO_DELIVERY_SENDERS);
    const daemon = startWorkerDaemon({
      approvedSenderActorIds:
        approvedList === undefined ? undefined : new Set(approvedList),
      claudePath: env.DISPATCH_CLAUDE_PATH,
      draftQuietWindowMs: parseOptionalNonNegativeInt(
        env.DISPATCH_DRAFT_WAIT_MS
      ),
      hookStateDir: defaultHookStateDir(env),
      hostId: ensuredHost.id,
      identity,
      notifyThreadIds: new Set(parseCsvList(env.DISPATCH_NOTIFY_THREADS)),
      pollIntervalMs: parseOptionalNonNegativeInt(env.DISPATCH_POLL_MS),
      rexServer: cfg.rexServer,
      webhookEmitter: createOptionalWebhookEmitter(
        identity.databaseConnection(),
        env
      ),
    });

    tunnelProcess = maybeStartTunnel(
      options.tunnel,
      mcpServer.port,
      cfg.rexServer
    );

    writeServerState(
      {
        hostId: ensuredHost.id,
        hostName: ensuredHost.name,
        instanceId,
        ...(mcpServer.localHealthUrl === undefined
          ? {}
          : { localHealthUrl: mcpServer.localHealthUrl }),
        mcpUrl: mcpServer.mcpUrl,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        ...(tunnelProcess === null ? {} : { tunnelPid: tunnelProcess.pid }),
      },
      env
    );
    stateOwned = true;
    if (options.hostName !== undefined) {
      saveServerHostName(cfg.hostName, env).unwrap();
    }

    writeStartupBanner(options, {
      configPath: cfg.configPath,
      generatedToken: cfg.generatedToken,
      hostId: ensuredHost.id,
      hostName: ensuredHost.name,
      mcpUrl: mcpServer.mcpUrl,
      pid: process.pid,
      ...(options.printToken === true ? { bearerToken: cfg.bearerToken } : {}),
    });

    void noticeUpdates(options, env);

    const shutdown = Promise.withResolvers<null>();
    const onSignal = (): void => shutdown.resolve(null);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    await openConfiguredTuiTab(identity, cfg.hostName, cfg.rexServer, env);
    await daemon.runTick();
    await shutdown.promise;

    await daemon.stop();
    return 0;
  } finally {
    if (tunnelProcess !== null) {
      tunnelProcess.kill();
    }
    if (mcpServer !== null) {
      await mcpServer.stop();
    }
    if (stateOwned && readServerState(env)?.instanceId === instanceId) {
      removeServerState(env);
    }
    await opened.value.drain();
  }
};

const printServerUsage = (): void => {
  process.stdout.write(
    `${[
      'Usage: dispatch server <start|stop|status> [options]',
      '',
      'Commands:',
      '  start    Start the local Dispatch worker daemon and bearer HTTP MCP server',
      '  stop     Stop the running local Dispatch server',
      '  status   Show running status, host identity, and MCP URL',
      '',
      'Options (start):',
      '  --host-name <name>   Host name for this machine (saved for later starts once started)',
      '                       A name not used before registers a new host; agents',
      '                       stay with the host they were started on',
      '  --bind <addr>        HTTP bind address (default: 127.0.0.1)',
      '  --port <port>        HTTP port (default: 7820)',
      '  --rex-server <addr>  Rex server address override',
      '  --tunnel             Also launch `rex forward` for the MCP port',
      '  --daemon             Run detached in the background; returns once it answers',
      '  --print-token        Print the bearer token on startup',
      '  --json               Output machine-readable JSON',
      '  -h, --help           Show this help',
    ].join('\n')}\n`
  );
};

const parseStartFlags = (
  rest: readonly string[],
  json: boolean
): ServerStartOptions | { error: string } => {
  const options: ServerStartOptions = {
    daemon: rest.includes('--daemon'),
    json,
    printToken: rest.includes('--print-token'),
    tunnel: rest.includes('--tunnel'),
  };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    const next = rest[i + 1];
    if (flag === '--host-name' && next !== undefined) {
      options.hostName = next;
      i += 1;
    } else if (flag === '--bind' && next !== undefined) {
      options.bind = next;
      i += 1;
    } else if (flag === '--port' && next !== undefined) {
      const parsed = Number.parseInt(next, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) {
        return { error: `Invalid --port value "${next}"` };
      }
      options.port = parsed;
      i += 1;
    } else if (flag === '--rex-server' && next !== undefined) {
      options.rexServer = next;
      i += 1;
    }
  }
  return options;
};

const runServerStatusSubcommand = async (
  json: boolean,
  env: NodeJS.ProcessEnv
): Promise<number> => {
  const status = await getServerStatus(env);
  if (json) {
    process.stdout.write(`${JSON.stringify(status)}\n`);
  } else if (status.running) {
    process.stdout.write(
      `Dispatch server is running (pid=${status.pid}, host=${status.hostName} [${status.hostId}], mcp=${status.mcpUrl ?? 'none'}, healthy=${status.healthy})\n`
    );
  } else if (status.state === 'unknown') {
    process.stdout.write(`${describeUnansweredServer(status.pid, env)}\n`);
  } else {
    process.stdout.write('Dispatch server is stopped.\n');
  }
  return status.state === 'running' ? 0 : 1;
};

const runServerStopSubcommand = async (
  json: boolean,
  env: NodeJS.ProcessEnv
): Promise<number> => {
  const result = await stopRunningServer(env);
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.stopped || result.alreadyStopped ? 0 : 1;
  }
  if (result.stopped) {
    process.stdout.write(`Stopped Dispatch server (pid=${result.pid}).\n`);
    return 0;
  }
  if (result.alreadyStopped) {
    process.stdout.write('Dispatch server is not running.\n');
    return 0;
  }
  if (result.unknown === true) {
    process.stderr.write(`${describeUnansweredServer(result.pid, env)}\n`);
    return 1;
  }
  process.stderr.write(
    `Timed out waiting for Dispatch server (pid=${result.pid}) to stop.\n`
  );
  return 1;
};

export const runServerCommand = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<number> => {
  const [subcommand, ...rest] = args;
  if (
    subcommand === undefined ||
    args.includes('-h') ||
    args.includes('--help')
  ) {
    printServerUsage();
    return 0;
  }
  const json = rest.includes('--json');
  if (subcommand === 'status') {
    return await runServerStatusSubcommand(json, env);
  }
  if (subcommand === 'stop') {
    return await runServerStopSubcommand(json, env);
  }
  if (subcommand !== 'start') {
    process.stderr.write(`Unknown server subcommand "${subcommand}".\n`);
    printServerUsage();
    return 1;
  }
  if (rest.includes('-h') || rest.includes('--help')) {
    printServerUsage();
    return 0;
  }
  const parsed = parseStartFlags(rest, json);
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const existing = await getServerStatus(env);
  if (existing.running) {
    process.stdout.write(
      json
        ? `${JSON.stringify({ alreadyRunning: true, ...existing })}\n`
        : `Dispatch server is already running (pid=${existing.pid}, mcp=${existing.mcpUrl ?? 'none'}).\n`
    );
    return 0;
  }
  if (existing.state === 'unknown') {
    process.stderr.write(`${describeUnansweredServer(existing.pid, env)}\n`);
    return 1;
  }
  if (parsed.daemon === true) {
    return await startDetachedServer(parsed, env);
  }
  return await startForegroundServer(parsed, env);
};
