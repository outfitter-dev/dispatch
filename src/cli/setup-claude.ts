import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import * as Trails from '@ontrails/core';

import {
  dispatchConfigSchema,
  readDispatchConfig,
  remoteEndpointsMatch,
  resolveDispatchConfigPath,
  writeDispatchConfig,
} from './config.js';
import type { DispatchConfig } from './config.js';

export const DISPATCH_CLAUDE_CHANNEL_SERVER_NAME = 'dispatch-channel';

export type ClaudeSetupScope = 'local' | 'user';

export interface ClaudeChannelMcpEntry {
  readonly args: readonly string[];
  readonly command: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface SetupClaudeOptions {
  readonly command?: string;
  readonly cwd?: string;
  readonly dryRun?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly observeOnly?: boolean;
  readonly remoteToken?: string;
  readonly remoteUrl?: string;
  readonly saveRemote?: boolean;
  readonly scope?: ClaudeSetupScope;
}

export interface SetupClaudeResult {
  readonly changed: boolean;
  readonly configPath?: string;
  readonly dryRun: boolean;
  readonly entry: ClaudeChannelMcpEntry;
  /** No token is saved for the remote URL that this setup configures. */
  readonly remoteTokenRequired: boolean;
  readonly savedRemoteConfig: boolean;
  readonly scope: ClaudeSetupScope;
  readonly serverName: typeof DISPATCH_CLAUDE_CHANNEL_SERVER_NAME;
  readonly target: 'claude';
  readonly targetPath: string;
  readonly written: boolean;
}

export interface ClaudeChannelRegistration {
  readonly configured: boolean;
  readonly entry?: ClaudeChannelMcpEntry;
  readonly path?: string;
  readonly rawEntry?: Readonly<Record<string, unknown>>;
  readonly scope?: ClaudeSetupScope;
}

export interface ParsedSetupClaudeArgs {
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly observeOnly: boolean;
  readonly remoteToken?: string;
  readonly remoteUrl?: string;
  readonly saveRemote: boolean;
  readonly scope: ClaudeSetupScope;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const validateSafeRemoteUrl = (
  rawUrl: string
): Trails.Result<string, Trails.ValidationError> => {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Remote MCP URL must use http or https protocol: "${rawUrl}"`
        )
      );
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'Remote MCP URL must not contain embedded credentials; store bearer tokens in ~/.config/dispatch/config.json or DISPATCH_REMOTE_TOKEN'
        )
      );
    }
    return Trails.Result.ok(parsed.toString());
  } catch {
    return Trails.Result.err(
      new Trails.ValidationError(`Invalid --remote URL "${rawUrl}".`)
    );
  }
};

export const buildClaudeChannelMcpEntry = (options: {
  readonly command?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly observeOnly?: boolean;
  readonly remoteUrl?: string;
}): ClaudeChannelMcpEntry => {
  const args: string[] = ['channel'];
  if (options.remoteUrl !== undefined) {
    args.push('--remote', options.remoteUrl);
  }
  if (options.observeOnly === true) {
    args.push('--observe-only');
  }
  return {
    args,
    command: options.command ?? 'dispatch',
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
  };
};

const managedFieldsEqual = (
  existing: unknown,
  expected: ClaudeChannelMcpEntry
): boolean => {
  if (!isPlainObject(existing)) {
    return false;
  }
  if (existing.command !== expected.command || !Array.isArray(existing.args)) {
    return false;
  }
  return (
    existing.args.length === expected.args.length &&
    existing.args.every((item, idx) => item === expected.args[idx])
  );
};

const extractStringEnv = (
  raw: unknown
): Readonly<Record<string, string>> | undefined => {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const entries = Object.entries(raw).filter(
    (pair): pair is [string, string] => typeof pair[1] === 'string'
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const parseEntry = (raw: unknown): ClaudeChannelMcpEntry | undefined => {
  if (!isPlainObject(raw) || typeof raw.command !== 'string') {
    return undefined;
  }
  const args = Array.isArray(raw.args)
    ? raw.args.filter((item): item is string => typeof item === 'string')
    : [];
  const env = extractStringEnv(raw.env);
  return {
    args,
    command: raw.command,
    ...(env === undefined ? {} : { env }),
  };
};

const checkTargetNotSymlink = (
  filePath: string
): Trails.Result<
  { exists: boolean; mode?: number },
  Trails.ValidationError
> => {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Refusing to read or modify symlinked Claude MCP config: ${filePath}`
        )
      );
    }
    return Trails.Result.ok({ exists: true, mode: stat.mode % 0o1000 });
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return Trails.Result.ok({ exists: false });
    }
    return Trails.Result.err(
      new Trails.ValidationError(
        `Could not inspect ${filePath}: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
};

const readJsonObjectFile = (
  filePath: string
): Trails.Result<Record<string, unknown>, Trails.ValidationError> => {
  try {
    const raw = readFileSync(filePath, 'utf-8');
    if (raw.trim().length === 0) {
      return Trails.Result.ok({});
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Expected a JSON object in ${filePath}, found ${Array.isArray(parsed) ? 'array' : typeof parsed}`
        )
      );
    }
    return Trails.Result.ok(parsed);
  } catch (error) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Could not parse JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
};

const writeJsonAtomic = (
  filePath: string,
  value: Record<string, unknown>,
  mode: number
): void => {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf-8',
    mode,
  });
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
};

const writeClaudeConfig = (
  filePath: string,
  value: Record<string, unknown>,
  mode: number
): Trails.Result<void, Trails.InternalError> => {
  try {
    writeJsonAtomic(filePath, value, mode);
    return Trails.Result.ok();
  } catch (error) {
    return Trails.Result.err(
      new Trails.InternalError(
        `Could not write Claude MCP config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
};

export const resolveClaudeConfigHome = (
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string
): string => {
  if (homeDir !== undefined && homeDir.trim().length > 0) {
    return resolve(homeDir);
  }
  const envHome = env.HOME?.trim();
  if (envHome !== undefined && envHome.length > 0) {
    return resolve(envHome);
  }
  return homedir();
};

export const resolveClaudeTargetPath = (
  scope: ClaudeSetupScope,
  cwd: string,
  homeDir: string
): string =>
  scope === 'user'
    ? join(resolve(homeDir), '.claude.json')
    : join(resolve(cwd), '.mcp.json');

const readRegisteredEntryFromFile = (
  filePath: string
):
  | {
      entry: ClaudeChannelMcpEntry;
      rawEntry: Readonly<Record<string, unknown>>;
    }
  | undefined => {
  if (!existsSync(filePath)) {
    return undefined;
  }
  const check = checkTargetNotSymlink(filePath);
  if (check.isErr() || !check.value.exists) {
    return undefined;
  }
  const parsed = readJsonObjectFile(filePath);
  if (parsed.isErr()) {
    return undefined;
  }
  const { mcpServers } = parsed.value;
  if (!isPlainObject(mcpServers)) {
    return undefined;
  }
  const rawEntry = mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME];
  const entry = parseEntry(rawEntry);
  if (entry === undefined || !isPlainObject(rawEntry)) {
    return undefined;
  }
  return { entry, rawEntry };
};

interface RegistrationLookup {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

export const detectScopedRegistration = (
  scope: ClaudeSetupScope,
  options: RegistrationLookup
): ClaudeChannelRegistration => {
  const home = resolveClaudeConfigHome(options.env, options.homeDir);
  const path = resolveClaudeTargetPath(scope, options.cwd, home);
  const match = readRegisteredEntryFromFile(path);
  return match === undefined
    ? { configured: false }
    : {
        configured: true,
        entry: match.entry,
        path,
        rawEntry: match.rawEntry,
        scope,
      };
};

export const detectClaudeChannelRegistration = (
  options: RegistrationLookup
): ClaudeChannelRegistration => {
  const local = detectScopedRegistration('local', options);
  return local.configured ? local : detectScopedRegistration('user', options);
};

const resolveOptionalRemoteUrl = (
  rawUrl: string | undefined
): Trails.Result<string | undefined, Trails.ValidationError> => {
  if (rawUrl === undefined) {
    return Trails.Result.ok();
  }
  return validateSafeRemoteUrl(rawUrl);
};

const validateCandidateDispatchConfig = (
  candidate: DispatchConfig
): Trails.Result<DispatchConfig, Trails.ValidationError> => {
  const parsed = dispatchConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Invalid Dispatch config: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`
      )
    );
  }
  return Trails.Result.ok(parsed.data);
};

const prepareRemoteDispatchConfig = (
  env: NodeJS.ProcessEnv,
  normalizedRemoteUrl: string | undefined,
  remoteToken: string | undefined,
  saveRemoteFlag: boolean
): Trails.Result<
  {
    candidateConfig?: DispatchConfig;
    configPath?: string;
    existingRemoteUrl?: string;
    tokenOnlyRotation: boolean;
  },
  Trails.TrailsError
> => {
  const needsDispatchConfig =
    remoteToken !== undefined ||
    (normalizedRemoteUrl !== undefined &&
      (saveRemoteFlag || normalizedRemoteUrl.length > 0));
  if (!needsDispatchConfig) {
    return Trails.Result.ok({ tokenOnlyRotation: false });
  }
  const loaded = readDispatchConfig(env);
  if (loaded.isErr()) {
    return loaded;
  }
  const existing = loaded.value;

  if (remoteToken !== undefined && normalizedRemoteUrl === undefined) {
    if (existing.remoteUrl === undefined) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'Cannot save --token without a remote URL; pass --remote <url> or configure remoteUrl in ~/.config/dispatch/config.json first'
        )
      );
    }
    const validated = validateCandidateDispatchConfig({
      ...existing,
      remoteToken,
    });
    if (validated.isErr()) {
      return validated;
    }
    return Trails.Result.ok({
      candidateConfig: validated.value,
      configPath: resolveDispatchConfigPath(env),
      existingRemoteUrl: existing.remoteUrl,
      tokenOnlyRotation: true,
    });
  }

  const { remoteToken: savedToken, ...settings } = existing;
  const keepsSavedToken =
    savedToken !== undefined &&
    (normalizedRemoteUrl === undefined ||
      (existing.remoteUrl !== undefined &&
        remoteEndpointsMatch(existing.remoteUrl, normalizedRemoteUrl)));
  const validated = validateCandidateDispatchConfig({
    ...settings,
    ...(keepsSavedToken ? { remoteToken: savedToken } : {}),
    ...(normalizedRemoteUrl === undefined
      ? {}
      : { remoteUrl: normalizedRemoteUrl }),
    ...(remoteToken === undefined ? {} : { remoteToken }),
  });
  if (validated.isErr()) {
    return validated;
  }
  return Trails.Result.ok({
    candidateConfig: validated.value,
    configPath: resolveDispatchConfigPath(env),
    existingRemoteUrl: existing.remoteUrl,
    tokenOnlyRotation: false,
  });
};

/**
 * The remote named by `--remote <url>` or `--remote=<url>`. The last one counts,
 * as it does for the channel.
 */
export const extractRemoteArg = (
  args: readonly string[]
): string | undefined => {
  let remote: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg.startsWith('--remote=')) {
      remote = arg.slice('--remote='.length);
    }
    if (arg === '--remote') {
      i += 1;
      remote = args[i];
    }
  }
  return remote;
};

/** The saved remote. An unreadable config names none, as for the channel. */
export const readSavedRemoteUrl = (
  env: NodeJS.ProcessEnv
): string | undefined => {
  const config = readDispatchConfig(env);
  return config.isOk() ? config.value.remoteUrl : undefined;
};

/**
 * The remote the channel uses for an entry, in the order the channel resolves
 * it: the entry's arguments, the entry's environment, the environment Claude
 * Code runs in, then the saved remote.
 */
export const resolveEntryRemote = (
  entry: { readonly args?: unknown; readonly env?: unknown },
  env: NodeJS.ProcessEnv,
  savedRemoteUrl?: string
): string | undefined => {
  const rawArgs: readonly unknown[] = Array.isArray(entry.args)
    ? entry.args
    : [];
  const args = rawArgs.filter((arg) => typeof arg === 'string');
  const fromArgs = extractRemoteArg(args)?.trim();
  if (fromArgs) {
    return fromArgs;
  }
  if (args.includes('--local')) {
    return undefined;
  }
  const channelEnv = { ...env, ...extractStringEnv(entry.env) };
  return (
    channelEnv.DISPATCH_REMOTE_URL?.trim() ||
    savedRemoteUrl?.trim() ||
    undefined
  );
};

const isSameRemote = (
  left: string | undefined,
  right: string | undefined
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    remoteEndpointsMatch(left, right));

/** Entry arguments without `--local` and `--remote`, and without `--token` unless it is kept. */
export const stripEndpointArgs = (
  args: readonly string[],
  keepsToken: boolean
): string[] => {
  const result: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--local' || arg.startsWith('--remote=')) {
      continue;
    }
    if (arg === '--remote' || (arg === '--token' && !keepsToken)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('--token=') && !keepsToken) {
      continue;
    }
    result.push(arg);
  }
  return result;
};

const dropEnvToken = (entry: Record<string, unknown>): void => {
  if (!isPlainObject(entry.env) || !('DISPATCH_REMOTE_TOKEN' in entry.env)) {
    return;
  }
  const { DISPATCH_REMOTE_TOKEN: _dropped, ...env } = entry.env;
  if (Object.keys(env).length > 0) {
    entry.env = env;
  } else {
    delete entry.env;
  }
};

// A token in the entry's environment belongs to the remote that the entry used.
const dropTokenOfPreviousRemote = (
  mergedEntry: Record<string, unknown>,
  previousEntry: unknown,
  env: NodeJS.ProcessEnv,
  savedRemoteUrl: string | undefined
): void => {
  if (
    isPlainObject(previousEntry) &&
    !isSameRemote(
      resolveEntryRemote(previousEntry, env, savedRemoteUrl),
      resolveEntryRemote(mergedEntry, env, savedRemoteUrl)
    )
  ) {
    dropEnvToken(mergedEntry);
  }
};

const entryHoldsToken = (entry: ClaudeChannelMcpEntry): boolean =>
  entry.env?.DISPATCH_REMOTE_TOKEN !== undefined ||
  entry.args.some((arg) => arg === '--token' || arg.startsWith('--token='));

/** The entry reads the saved remote from the config that this setup writes. */
const readsSavedConfig = (
  entry: ClaudeChannelMcpEntry,
  env: NodeJS.ProcessEnv
): boolean =>
  resolve(resolveDispatchConfigPath({ ...env, ...entry.env })) ===
  resolve(resolveDispatchConfigPath(env));

/**
 * Saving another remote also moves an entry in the other scope that names
 * none. Setup edits the chosen scope only, so it stops before writing anything
 * when that entry holds a token that would go to another remote.
 */
const checkOtherEntryKeepsRemote = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly nextConfig: DispatchConfig | undefined;
  readonly otherScope: ClaudeSetupScope;
  readonly path: string;
  readonly savedRemoteUrl: string | undefined;
}): Trails.Result<void, Trails.ValidationError> => {
  const { env, nextConfig, otherScope, path, savedRemoteUrl } = input;
  if (
    nextConfig === undefined ||
    isSameRemote(savedRemoteUrl, nextConfig.remoteUrl) ||
    !existsSync(path)
  ) {
    return Trails.Result.ok();
  }
  const file = readJsonObjectFile(path);
  if (file.isErr() || !isPlainObject(file.value.mcpServers)) {
    // Claude Code cannot use this file either.
    return Trails.Result.ok();
  }
  const entry = parseEntry(
    file.value.mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]
  );
  if (
    entry === undefined ||
    !entryHoldsToken(entry) ||
    entry.args.includes('--local') ||
    resolveEntryRemote(entry, {}) !== undefined ||
    !readsSavedConfig(entry, env) ||
    isSameRemote(
      resolveEntryRemote(entry, env, savedRemoteUrl),
      nextConfig.remoteUrl
    )
  ) {
    return Trails.Result.ok();
  }
  return Trails.Result.err(
    new Trails.ValidationError(
      `The "${DISPATCH_CLAUDE_CHANNEL_SERVER_NAME}" entry in ${path} has a token of its own and names no remote, so it would follow the remote that this setup saves. Nothing was written. Run \`dispatch setup claude --scope ${otherScope} --remote <url>\` with the remote that token belongs to, or remove that entry, then run this setup again.`
    )
  );
};

const loadMergedMcpTarget = (
  targetPath: string,
  entry: ClaudeChannelMcpEntry,
  env: NodeJS.ProcessEnv,
  savedRemoteUrl: string | undefined
): Trails.Result<
  {
    changed: boolean;
    effectiveEntry: ClaudeChannelMcpEntry;
    fileMode?: number;
    merged: Record<string, unknown>;
  },
  Trails.ValidationError
> => {
  const symlinkCheck = checkTargetNotSymlink(targetPath);
  if (symlinkCheck.isErr()) {
    return symlinkCheck;
  }
  const existingResult = symlinkCheck.value.exists
    ? readJsonObjectFile(targetPath)
    : Trails.Result.ok<Record<string, unknown>>({});
  if (existingResult.isErr()) {
    return existingResult;
  }
  const existing = existingResult.value;
  if (
    existing.mcpServers !== undefined &&
    !isPlainObject(existing.mcpServers)
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Expected "mcpServers" in ${targetPath} to be a JSON object`
      )
    );
  }
  const existingServers = isPlainObject(existing.mcpServers)
    ? existing.mcpServers
    : {};
  const existingEntryRaw = existingServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME];
  const alreadyEqual =
    symlinkCheck.value.exists && managedFieldsEqual(existingEntryRaw, entry);
  const mergedEntry: Record<string, unknown> = {
    ...(isPlainObject(existingEntryRaw) ? existingEntryRaw : {}),
    args: [...entry.args],
    command: entry.command,
  };
  dropTokenOfPreviousRemote(mergedEntry, existingEntryRaw, env, savedRemoteUrl);
  const preservedEnv = extractStringEnv(mergedEntry.env);
  const effectiveEntry: ClaudeChannelMcpEntry = {
    args: entry.args,
    command: entry.command,
    ...(preservedEnv === undefined ? {} : { env: preservedEnv }),
  };
  return Trails.Result.ok({
    changed: !alreadyEqual,
    effectiveEntry,
    fileMode: symlinkCheck.value.mode,
    merged: {
      ...existing,
      mcpServers: {
        ...existingServers,
        [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: mergedEntry,
      },
    },
  });
};

const commitRemoteDispatchConfig = (
  candidateConfig: DispatchConfig | undefined,
  env: NodeJS.ProcessEnv,
  dryRun: boolean
): Trails.Result<
  { configPath?: string; savedRemoteConfig: boolean },
  Trails.TrailsError
> => {
  if (candidateConfig === undefined) {
    return Trails.Result.ok({ savedRemoteConfig: false });
  }
  if (dryRun) {
    return Trails.Result.ok({
      configPath: resolveDispatchConfigPath(env),
      savedRemoteConfig: false,
    });
  }
  const saved = writeDispatchConfig(candidateConfig, env);
  if (saved.isErr()) {
    return saved;
  }
  return Trails.Result.ok({
    configPath: saved.value,
    savedRemoteConfig: true,
  });
};

const runTokenOnlyRotation = (input: {
  readonly candidateConfig: DispatchConfig | undefined;
  readonly command?: string;
  readonly dryRun: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly existingRemoteUrl?: string;
  readonly observeOnly?: boolean;
  readonly scope: ClaudeSetupScope;
  readonly targetPath: string;
}): Trails.Result<SetupClaudeResult, Trails.TrailsError> => {
  const existingRegistered = readRegisteredEntryFromFile(input.targetPath);
  const committed = commitRemoteDispatchConfig(
    input.candidateConfig,
    input.env,
    input.dryRun
  );
  if (committed.isErr()) {
    return committed;
  }
  return Trails.Result.ok({
    changed: false,
    ...(committed.value.configPath === undefined
      ? {}
      : { configPath: committed.value.configPath }),
    dryRun: input.dryRun,
    entry:
      existingRegistered?.entry ??
      buildClaudeChannelMcpEntry({
        command: input.command,
        observeOnly: input.observeOnly,
        remoteUrl: input.existingRemoteUrl,
      }),
    remoteTokenRequired: false,
    savedRemoteConfig: committed.value.savedRemoteConfig,
    scope: input.scope,
    serverName: DISPATCH_CLAUDE_CHANNEL_SERVER_NAME,
    target: 'claude',
    targetPath: input.targetPath,
    written: false,
  });
};

const isRemoteTokenRequired = (
  remoteUrl: string | undefined,
  config: DispatchConfig | undefined,
  entry: ClaudeChannelMcpEntry
): boolean =>
  remoteUrl !== undefined &&
  config?.remoteToken === undefined &&
  entry.env?.DISPATCH_REMOTE_TOKEN === undefined;

export const setupClaudeMcpChannel = (
  options: SetupClaudeOptions = {}
): Trails.Result<SetupClaudeResult, Trails.TrailsError> => {
  const env = options.env ?? process.env;
  const scope: ClaudeSetupScope = options.scope ?? 'local';
  const cwd = resolve(options.cwd ?? process.cwd());
  const home = resolveClaudeConfigHome(env, options.homeDir);
  const dryRun = options.dryRun === true;
  const targetPath = resolveClaudeTargetPath(scope, cwd, home);

  const validatedRemote = resolveOptionalRemoteUrl(options.remoteUrl);
  if (validatedRemote.isErr()) {
    return validatedRemote;
  }
  const normalizedRemoteUrl = validatedRemote.value;

  const remotePrep = prepareRemoteDispatchConfig(
    env,
    normalizedRemoteUrl,
    options.remoteToken,
    options.saveRemote === true
  );
  if (remotePrep.isErr()) {
    return remotePrep;
  }

  // Token-only rotation (`--token` without `--remote`) updates Dispatch config
  // without modifying `.mcp.json` / `.claude.json`.
  if (remotePrep.value.tokenOnlyRotation) {
    return runTokenOnlyRotation({
      candidateConfig: remotePrep.value.candidateConfig,
      command: options.command,
      dryRun,
      env,
      existingRemoteUrl: remotePrep.value.existingRemoteUrl,
      observeOnly: options.observeOnly,
      scope,
      targetPath,
    });
  }

  const entry = buildClaudeChannelMcpEntry({
    command: options.command,
    observeOnly: options.observeOnly,
    remoteUrl: normalizedRemoteUrl,
  });
  // Read before this setup saves a new remote.
  const savedRemoteUrl = readSavedRemoteUrl(env);
  const prepared = loadMergedMcpTarget(targetPath, entry, env, savedRemoteUrl);
  if (prepared.isErr()) {
    return prepared;
  }
  const { changed, effectiveEntry, fileMode, merged } = prepared.value;

  // Checked before anything is written, in this scope or in the saved config.
  const otherScope: ClaudeSetupScope = scope === 'user' ? 'local' : 'user';
  const other = checkOtherEntryKeepsRemote({
    env,
    nextConfig: remotePrep.value.candidateConfig,
    otherScope,
    path: resolveClaudeTargetPath(otherScope, cwd, home),
    savedRemoteUrl,
  });
  if (other.isErr()) {
    return other;
  }

  // Commit private Dispatch config FIRST so a failed config write never
  // overwrites a working Claude MCP entry.
  const committed = commitRemoteDispatchConfig(
    remotePrep.value.candidateConfig,
    env,
    dryRun
  );
  if (committed.isErr()) {
    return committed;
  }

  let written = false;
  if (!dryRun && changed) {
    const mode = fileMode ?? (scope === 'user' ? 0o600 : 0o644);
    const targetWritten = writeClaudeConfig(targetPath, merged, mode);
    if (targetWritten.isErr()) {
      return targetWritten;
    }
    written = true;
  }

  return Trails.Result.ok({
    changed,
    ...(committed.value.configPath === undefined
      ? {}
      : { configPath: committed.value.configPath }),
    dryRun,
    entry: effectiveEntry,
    remoteTokenRequired: isRemoteTokenRequired(
      normalizedRemoteUrl,
      remotePrep.value.candidateConfig,
      effectiveEntry
    ),
    savedRemoteConfig: committed.value.savedRemoteConfig,
    scope,
    serverName: DISPATCH_CLAUDE_CHANNEL_SERVER_NAME,
    target: 'claude',
    targetPath,
    written,
  });
};

const printSetupClaudeUsage = (): void => {
  process.stdout.write(
    `${[
      'Usage: dispatch setup claude [options]',
      '',
      'Register the opt-in `dispatch-channel` MCP server for Claude Code.',
      '',
      'Options:',
      '  --scope <local|user>  Write to <cwd>/.mcp.json (default) or ~/.claude.json',
      '  --remote <url>        Configure remote HTTP MCP URL (also saves remoteUrl to Dispatch config; a new URL needs its own --token)',
      '  --token <token>       Save or rotate remote bearer token in 0600 ~/.config/dispatch/config.json (never .mcp.json)',
      '  --save-remote         Persist --remote URL in ~/.config/dispatch/config.json',
      '  --observe-only        Configure channel in observe-only mode',
      '  --dry-run             Preview changes without writing files',
      '  --json                Output machine-readable JSON',
      '  -h, --help            Show this help',
    ].join('\n')}\n`
  );
};

const readInlineFlag = (arg: string, prefix: string): string | undefined =>
  arg.startsWith(prefix) ? arg.slice(prefix.length) : undefined;

const parseScopeValue = (raw: string): ClaudeSetupScope | { error: string } => {
  if (raw === 'local' || raw === 'user') {
    return raw;
  }
  return {
    error: `Invalid --scope "${raw}". Expected "local" or "user".`,
  };
};

const SETUP_CLAUDE_VALUE_FLAGS = new Set(['--remote', '--scope', '--token']);
const SETUP_CLAUDE_BOOL_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--observe-only',
  '--save-remote',
]);

const extractValueFlag = (
  rest: readonly string[],
  index: number
):
  | { flag: string; nextIndex: number; value: string }
  | { error: string }
  | null => {
  const arg = rest[index];
  if (arg === undefined) {
    return null;
  }
  for (const flag of SETUP_CLAUDE_VALUE_FLAGS) {
    const inline = readInlineFlag(arg, `${flag}=`);
    if (inline !== undefined) {
      const trimmed = inline.trim();
      return trimmed.length === 0
        ? { error: `Missing value for option "${flag}".` }
        : { flag, nextIndex: index, value: trimmed };
    }
    if (arg === flag) {
      const next = rest[index + 1];
      if (next === undefined || next.startsWith('-')) {
        return { error: `Missing value for option "${flag}".` };
      }
      return { flag, nextIndex: index + 1, value: next.trim() };
    }
  }
  return null;
};

export const parseSetupClaudeArgs = (
  rest: readonly string[]
): ParsedSetupClaudeArgs | { error: string } | { help: true } => {
  const bools = new Set<string>();
  const values = new Map<string, string>();

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      return { help: true };
    }
    if (SETUP_CLAUDE_BOOL_FLAGS.has(arg)) {
      bools.add(arg);
      continue;
    }
    const extracted = extractValueFlag(rest, i);
    if (extracted === null) {
      return {
        error: `Unknown option "${arg}" for \`dispatch setup claude\`.`,
      };
    }
    if ('error' in extracted) {
      return extracted;
    }
    values.set(extracted.flag, extracted.value);
    i = extracted.nextIndex;
  }

  const rawScope = values.get('--scope') ?? 'local';
  const parsedScope = parseScopeValue(rawScope);
  if (typeof parsedScope !== 'string') {
    return parsedScope;
  }
  const remoteToken = values.get('--token');
  const remoteUrl = values.get('--remote');
  return {
    dryRun: bools.has('--dry-run'),
    json: bools.has('--json'),
    observeOnly: bools.has('--observe-only'),
    ...(remoteToken === undefined ? {} : { remoteToken }),
    ...(remoteUrl === undefined ? {} : { remoteUrl }),
    saveRemote: bools.has('--save-remote'),
    scope: parsedScope,
  };
};

const formatHumanSummary = (result: SetupClaudeResult): string => {
  const lines: string[] = [];
  if (result.dryRun) {
    lines.push(
      result.changed
        ? `Would update ${result.targetPath} (${result.scope} scope) with "${result.serverName}".`
        : `${result.targetPath} already has matching "${result.serverName}" entry.`
    );
  } else if (result.written) {
    lines.push(
      `Registered "${result.serverName}" in ${result.targetPath} (${result.scope} scope).`
    );
  } else {
    lines.push(
      `"${result.serverName}" is already up to date in ${result.targetPath}.`
    );
  }
  if (result.savedRemoteConfig && result.configPath !== undefined) {
    lines.push(`Saved remote settings to ${result.configPath} (0600).`);
  } else if (result.dryRun && result.configPath !== undefined) {
    lines.push(`Would save remote settings to ${result.configPath} (0600).`);
  }
  if (result.remoteTokenRequired) {
    lines.push(
      'This remote needs its own token, and none is saved for it. Save one with `dispatch setup claude --token <token>`.'
    );
  }
  return `${lines.join('\n')}\n`;
};

export const runSetupClaudeCommand = (
  rest: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  overrides: { readonly cwd?: string; readonly homeDir?: string } = {}
): number => {
  const parsed = parseSetupClaudeArgs(rest);
  if ('help' in parsed) {
    printSetupClaudeUsage();
    return 0;
  }
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    printSetupClaudeUsage();
    return 1;
  }
  const result = setupClaudeMcpChannel({
    cwd: overrides.cwd,
    dryRun: parsed.dryRun,
    env,
    homeDir: overrides.homeDir,
    observeOnly: parsed.observeOnly,
    remoteToken: parsed.remoteToken,
    remoteUrl: parsed.remoteUrl,
    saveRemote: parsed.saveRemote,
    scope: parsed.scope,
  });
  if (result.isErr()) {
    process.stderr.write(`${result.error.message}\n`);
    return 1;
  }
  process.stdout.write(
    parsed.json
      ? `${JSON.stringify(result.value)}\n`
      : formatHumanSummary(result.value)
  );
  return 0;
};
