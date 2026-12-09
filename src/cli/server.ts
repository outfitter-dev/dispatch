import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  defaultHookStateDir,
  startWorkerDaemon,
} from '../daemon/worker-daemon.js';
import { createLifecycleWebhookEmitter } from '../events/webhooks.js';
import { startOperatorMcpHttpServer } from '../http/operator-mcp.js';
import type { OperatorMcpHttpServerHandle } from '../http/operator-mcp.js';
import { identityStoreResource } from '../services/identity.js';
import type { IdentityStore } from '../store/identity/store.js';
import {
  ensureServerConfig,
  isPidAlive,
  readServerState,
  removeServerState,
  resolveServerLogPath,
  writeServerState,
} from './config.js';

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

const probeServerInstance = async (
  mcpUrl: string | undefined,
  expectedPid: number,
  expectedInstanceId: string | undefined
): Promise<{ healthy: boolean; identityVerified: boolean }> => {
  if (mcpUrl === undefined) {
    return { healthy: false, identityVerified: false };
  }
  try {
    const healthUrl = new URL('/health', mcpUrl).toString();
    const response = await fetch(healthUrl, {
      headers: { connection: 'close' },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      return { healthy: false, identityVerified: false };
    }
    const body = (await response.json()) as {
      instanceId?: unknown;
      ok?: unknown;
      pid?: unknown;
    };
    const healthy = body.ok === true;
    const identityVerified =
      healthy &&
      (expectedInstanceId === undefined
        ? body.pid === expectedPid
        : body.instanceId === expectedInstanceId && body.pid === expectedPid);
    return { healthy, identityVerified };
  } catch {
    return { healthy: false, identityVerified: false };
  }
};

export const getServerStatus = async (
  env: NodeJS.ProcessEnv = process.env
): Promise<{
  healthy: boolean;
  hostId?: string;
  hostName?: string;
  mcpUrl?: string;
  pid?: number;
  running: boolean;
  startedAt?: string;
  staleStateRemoved?: boolean;
}> => {
  const state = readServerState(env);
  if (state === null) {
    return { healthy: false, running: false };
  }
  if (!isPidAlive(state.pid)) {
    removeServerState(env);
    return { healthy: false, running: false, staleStateRemoved: true };
  }
  const probe = await probeServerInstance(
    state.mcpUrl,
    state.pid,
    state.instanceId
  );
  return {
    healthy: probe.identityVerified,
    hostId: state.hostId,
    hostName: state.hostName,
    mcpUrl: state.mcpUrl,
    pid: state.pid,
    running: probe.identityVerified,
    startedAt: state.startedAt,
  };
};

export const stopRunningServer = async (
  env: NodeJS.ProcessEnv = process.env
): Promise<{
  alreadyStopped: boolean;
  pid?: number;
  stopped: boolean;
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
  const probe = await probeServerInstance(
    state.mcpUrl,
    state.pid,
    state.instanceId
  );
  if (!probe.identityVerified) {
    removeServerState(env);
    return { alreadyStopped: true, pid: state.pid, stopped: false };
  }
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch {
    removeServerState(env);
    return { alreadyStopped: true, pid: state.pid, stopped: false };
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
): { logPath: string; pid: number } => {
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
  return { logPath, pid: child.pid };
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
  const opened = await identityStoreResource.create({
    config: undefined,
    cwd,
    env,
    workspaceRoot: cwd,
  });
  if (opened.isErr()) {
    process.stderr.write(
      `Could not open Dispatch identity store: ${opened.error.message}\n`
    );
    return 1;
  }
  const identity = opened.value;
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
      hostname: cfg.bind,
      identity,
      instanceId,
      port: cfg.port,
      tls: readTlsConfig(env),
    }).unwrap();

    const approvedList = parseCsvList(env.DISPATCH_AUTO_DELIVERY_SENDERS);
    const daemon = startWorkerDaemon({
      approvedSenderActorIds:
        approvedList === undefined ? undefined : new Set(approvedList),
      draftQuietWindowMs: parseOptionalNonNegativeInt(
        env.DISPATCH_DRAFT_WAIT_MS
      ),
      hookStateDir: defaultHookStateDir(env),
      hostId: ensuredHost.id,
      identity,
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
        mcpUrl: mcpServer.mcpUrl,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        ...(tunnelProcess === null ? {} : { tunnelPid: tunnelProcess.pid }),
      },
      env
    );
    stateOwned = true;

    writeStartupBanner(options, {
      configPath: cfg.configPath,
      generatedToken: cfg.generatedToken,
      hostId: ensuredHost.id,
      hostName: ensuredHost.name,
      mcpUrl: mcpServer.mcpUrl,
      pid: process.pid,
      ...(options.printToken === true ? { bearerToken: cfg.bearerToken } : {}),
    });

    const shutdown = Promise.withResolvers<null>();
    const onSignal = (): void => shutdown.resolve(null);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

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
    await identityStoreResource.dispose?.(identity);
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
      '  --host-name <name>   Host name for this machine (persisted in config)',
      '  --bind <addr>        HTTP bind address (default: 127.0.0.1)',
      '  --port <port>        HTTP port (default: 7820)',
      '  --rex-server <addr>  Rex server address override',
      '  --tunnel             Also launch `rex forward` for the MCP port',
      '  --daemon             Run detached in the background',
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
  } else {
    process.stdout.write('Dispatch server is stopped.\n');
  }
  return status.running && status.healthy ? 0 : 1;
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
  if (parsed.daemon === true) {
    const cfg = ensureServerConfig(env, {
      bind: parsed.bind,
      hostName: parsed.hostName,
      port: parsed.port,
      rexServer: parsed.rexServer,
    });
    if (cfg.isErr()) {
      process.stderr.write(`${cfg.error.message}\n`);
      return 1;
    }
    const launched = spawnDetachedServer(parsed, env);
    process.stdout.write(
      json
        ? `${JSON.stringify({
            configPath: cfg.value.configPath,
            daemon: true,
            logPath: launched.logPath,
            pid: launched.pid,
          })}\n`
        : `Started Dispatch server in background (pid=${launched.pid}, log=${launched.logPath}).\n`
    );
    return 0;
  }
  return await startForegroundServer(parsed, env);
};
