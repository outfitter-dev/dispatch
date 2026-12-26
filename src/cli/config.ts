import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import {
  DEFAULT_OPERATOR_MCP_HOST,
  DEFAULT_OPERATOR_MCP_PORT,
  MIN_BEARER_TOKEN_LENGTH,
} from '../http/operator-mcp-defaults.js';

export const dispatchPresetSchema = z
  .object({
    cwd: z.string().min(1).optional(),
    detached: z.boolean().optional(),
    mode: z.enum(['interactive', 'oneshot']).optional(),
    namePrefix: z.string().min(1).max(40).optional(),
    provider: z.enum(['claude', 'codex']).optional(),
    sandbox: z.string().min(1).optional(),
  })
  .strict();

export type DispatchPreset = z.infer<typeof dispatchPresetSchema>;

export const workspaceLabelSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, {
  error:
    'Expected 1-40 lowercase letters, digits or hyphens, starting with a letter',
});

export const workspaceTuiTabSchema = z.enum(['always', 'auto', 'never']);

export const dispatchWorkspaceSchema = z
  .object({
    sessionLabel: workspaceLabelSchema.optional(),
    tuiTab: workspaceTuiTabSchema.optional(),
    windowless: z.boolean().optional(),
  })
  .strict();

export const dispatchConfigSchema = z
  .object({
    bearerToken: z.string().min(MIN_BEARER_TOKEN_LENGTH).optional(),
    bind: z.string().min(1).optional(),
    hostName: z.string().trim().min(1).max(80).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    presets: z.record(z.string(), dispatchPresetSchema).optional(),
    remoteToken: z.string().min(MIN_BEARER_TOKEN_LENGTH).optional(),
    remoteUrl: z.string().url().optional(),
    rexServer: z.string().min(1).optional(),
    workspace: dispatchWorkspaceSchema.optional(),
  })
  .strict();

export type DispatchConfig = z.infer<typeof dispatchConfigSchema>;

export type WorkspaceSettings = Readonly<
  Required<z.infer<typeof dispatchWorkspaceSchema>>
>;

/** Fills in the defaults for every unset `workspace` setting. */
export const resolveWorkspaceSettings = (
  config: DispatchConfig
): WorkspaceSettings => ({
  sessionLabel: config.workspace?.sessionLabel ?? 'dispatch',
  tuiTab: config.workspace?.tuiTab ?? 'auto',
  windowless: config.workspace?.windowless ?? true,
});

export const serverStateSchema = z
  .object({
    hostId: z.string().min(1),
    hostName: z.string().min(1),
    instanceId: z.string().min(1).optional(),
    /** Loopback health address of a server that uses TLS or another interface. */
    localHealthUrl: z.string().url().optional(),
    mcpUrl: z.string().url().optional(),
    pid: z.number().int().positive(),
    startedAt: z.string().min(1),
    tunnelPid: z.number().int().positive().optional(),
  })
  .strict();

export type ServerState = z.infer<typeof serverStateSchema>;

export const resolveDispatchConfigDir = (
  env: NodeJS.ProcessEnv = process.env
): string => {
  const explicit = env.DISPATCH_CONFIG_DIR?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig && xdgConfig.length > 0) {
    return join(xdgConfig, 'dispatch');
  }
  return join(homedir(), '.config', 'dispatch');
};

export const resolveDispatchConfigPath = (
  env: NodeJS.ProcessEnv = process.env
): string => join(resolveDispatchConfigDir(env), 'config.json');

export const resolveDispatchStateDir = (
  env: NodeJS.ProcessEnv = process.env
): string => {
  const explicit = env.DISPATCH_STATE_DIR?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const xdgState = env.XDG_STATE_HOME?.trim();
  if (xdgState && xdgState.length > 0) {
    return join(xdgState, 'dispatch');
  }
  return join(homedir(), '.local', 'state', 'dispatch');
};

export const resolveServerStatePath = (
  env: NodeJS.ProcessEnv = process.env
): string => join(resolveDispatchStateDir(env), 'server.json');

export const resolveServerLogPath = (
  env: NodeJS.ProcessEnv = process.env
): string => join(resolveDispatchStateDir(env), 'server.log');

const ensurePrivateDir = (dirPath: string): void => {
  mkdirSync(dirPath, { mode: 0o700, recursive: true });
  chmodSync(dirPath, 0o700);
};

const assertNotSymlink = (filePath: string): void => {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked Dispatch file: ${filePath}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return;
    }
    throw error;
  }
};

/** Atomically writes owner-only JSON, and refuses to follow a symlink. */
export const writePrivateJson = (filePath: string, value: unknown): void => {
  ensurePrivateDir(dirname(filePath));
  assertNotSymlink(filePath);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
};

export const generateBearerToken = (): string =>
  randomBytes(32).toString('hex');

export const readDispatchConfig = (
  env: NodeJS.ProcessEnv = process.env
): Trails.Result<DispatchConfig, Trails.TrailsError> => {
  const filePath = resolveDispatchConfigPath(env);
  try {
    assertNotSymlink(filePath);
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = dispatchConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Invalid Dispatch config at ${filePath}: ${parsed.error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; ')}`
        )
      );
    }
    return Trails.Result.ok(parsed.data);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return Trails.Result.ok({});
    }
    return Trails.Result.err(
      new Trails.InternalError(
        `Could not read Dispatch config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
};

export const writeDispatchConfig = (
  config: DispatchConfig,
  env: NodeJS.ProcessEnv = process.env
): Trails.Result<string, Trails.TrailsError> => {
  const parsed = dispatchConfigSchema.safeParse(config);
  if (!parsed.success) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Invalid Dispatch config: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`
      )
    );
  }
  const filePath = resolveDispatchConfigPath(env);
  try {
    writePrivateJson(filePath, parsed.data);
    return Trails.Result.ok(filePath);
  } catch (error) {
    return Trails.Result.err(
      new Trails.InternalError(
        `Could not write Dispatch config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
};

/** A saved remote token belongs to one origin and path. */
export const remoteEndpointsMatch = (left: string, right: string): boolean => {
  try {
    const parsedLeft = new URL(left);
    const parsedRight = new URL(right);
    return (
      parsedLeft.origin === parsedRight.origin &&
      parsedLeft.pathname === parsedRight.pathname
    );
  } catch {
    return false;
  }
};

export type ResolvedServerConfig = Readonly<{
  bearerToken: string;
  bind: string;
  configPath: string;
  generatedToken: boolean;
  hostName: string;
  port: number;
  rexServer?: string;
}>;

const defaultHostName = (): string => 'local';

const resolveTokenValue = (
  env: NodeJS.ProcessEnv,
  existing: DispatchConfig
): { bearerToken: string; generatedToken: boolean } => {
  const envToken = env.DISPATCH_MCP_BEARER_TOKEN?.trim();
  if (envToken !== undefined && envToken.length > 0) {
    return { bearerToken: envToken, generatedToken: false };
  }
  const existingToken = existing.bearerToken?.trim();
  if (existingToken !== undefined && existingToken.length > 0) {
    return { bearerToken: existingToken, generatedToken: false };
  }
  return { bearerToken: generateBearerToken(), generatedToken: true };
};

const resolveEnvPort = (
  env: NodeJS.ProcessEnv
): Trails.Result<number | undefined, Trails.ValidationError> => {
  const envPortRaw = env.DISPATCH_MCP_PORT?.trim();
  if (envPortRaw === undefined || envPortRaw.length === 0) {
    return Trails.Result.ok();
  }
  const parsed = Number.parseInt(envPortRaw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Invalid DISPATCH_MCP_PORT "${envPortRaw}": expected 1-65535`
      )
    );
  }
  return Trails.Result.ok(parsed);
};

const firstDefined = <T>(
  ...values: readonly (T | undefined)[]
): T | undefined => values.find((value) => value !== undefined);

const persistInitialConfig = (
  existing: DispatchConfig,
  resolved: Omit<ResolvedServerConfig, 'configPath' | 'generatedToken'>,
  hostName: string | undefined,
  env: NodeJS.ProcessEnv
): Trails.Result<string, Trails.TrailsError> =>
  writeDispatchConfig(
    {
      ...existing,
      bearerToken: existing.bearerToken ?? resolved.bearerToken,
      bind: existing.bind ?? resolved.bind,
      ...(hostName === undefined ? {} : { hostName }),
      port: existing.port ?? resolved.port,
      ...(resolved.rexServer === undefined
        ? {}
        : { rexServer: resolved.rexServer }),
    },
    env
  );

/** Makes a host name the default for later starts. */
export const saveServerHostName = (
  hostName: string,
  env: NodeJS.ProcessEnv = process.env
): Trails.Result<string, Trails.TrailsError> => {
  const loaded = readDispatchConfig(env);
  if (loaded.isErr()) {
    return loaded;
  }
  return loaded.value.hostName === hostName
    ? Trails.Result.ok(resolveDispatchConfigPath(env))
    : writeDispatchConfig({ ...loaded.value, hostName }, env);
};

/**
 * Loads `~/.config/dispatch/config.json` and ensures a persistent 0600 bearer
 * token exists when none was supplied via environment or config, so
 * `dispatch server start` works on a fresh machine with zero manual env vars.
 * An overriding host name is not saved here; `saveServerHostName` does that once
 * the server has started.
 */
export const ensureServerConfig = (
  env: NodeJS.ProcessEnv = process.env,
  overrides: Readonly<{
    bind?: string;
    hostName?: string;
    port?: number;
    rexServer?: string;
  }> = {}
): Trails.Result<ResolvedServerConfig, Trails.TrailsError> => {
  const loaded = readDispatchConfig(env);
  if (loaded.isErr()) {
    return loaded;
  }
  const envPort = resolveEnvPort(env);
  if (envPort.isErr()) {
    return envPort;
  }
  const requestedHostName = dispatchConfigSchema.shape.hostName.safeParse(
    overrides.hostName
  );
  if (!requestedHostName.success) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Invalid host name: expected 1-80 characters that are not all blank'
      )
    );
  }
  const existing = loaded.value;
  const { bearerToken, generatedToken } = resolveTokenValue(env, existing);
  const hostName =
    firstDefined(
      requestedHostName.data,
      env.DISPATCH_HOST_NAME,
      env.DISPATCH_STATION_NAME,
      existing.hostName
    ) ?? defaultHostName();
  const bind =
    firstDefined(overrides.bind, env.DISPATCH_MCP_BIND, existing.bind) ??
    DEFAULT_OPERATOR_MCP_HOST;
  const port =
    firstDefined(overrides.port, envPort.value, existing.port) ??
    DEFAULT_OPERATOR_MCP_PORT;
  const rexServer = firstDefined(
    overrides.rexServer,
    env.DISPATCH_REX_SERVER,
    existing.rexServer
  );

  const configPath = resolveDispatchConfigPath(env);
  const resolved = {
    bearerToken,
    bind,
    hostName,
    port,
    ...(rexServer === undefined ? {} : { rexServer }),
  };
  if (generatedToken || existing.hostName === undefined) {
    const saved = persistInitialConfig(
      existing,
      resolved,
      existing.hostName ??
        (requestedHostName.data === undefined ? hostName : undefined),
      env
    );
    if (saved.isErr()) {
      return saved;
    }
  }
  return Trails.Result.ok({
    ...resolved,
    configPath,
    generatedToken,
  });
};

export const readServerState = (
  env: NodeJS.ProcessEnv = process.env
): ServerState | null => {
  const filePath = resolveServerStatePath(env);
  try {
    assertNotSymlink(filePath);
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = serverStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

export const writeServerState = (
  state: ServerState,
  env: NodeJS.ProcessEnv = process.env
): void => {
  writePrivateJson(resolveServerStatePath(env), state);
};

export const removeServerState = (
  env: NodeJS.ProcessEnv = process.env
): void => {
  rmSync(resolveServerStatePath(env), { force: true });
};

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'EPERM'
    );
  }
};
