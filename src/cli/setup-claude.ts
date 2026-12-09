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
  readDispatchConfig,
  resolveDispatchConfigPath,
  writeDispatchConfig,
} from './config.js';

export const DISPATCH_CLAUDE_CHANNEL_SERVER_NAME = 'dispatch-channel';

export type ClaudeSetupScope = 'local' | 'user';

export interface ClaudeChannelMcpEntry {
  readonly args: readonly string[];
  readonly command: string;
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
  };
};

const entriesEqual = (
  existing: unknown,
  expected: ClaudeChannelMcpEntry
): boolean => {
  if (!isPlainObject(existing)) {
    return false;
  }
  if (existing.command !== expected.command) {
    return false;
  }
  if (!Array.isArray(existing.args)) {
    return false;
  }
  const existingKeys = Object.keys(existing).filter(
    (key) => existing[key] !== undefined
  );
  if (existingKeys.length !== 2) {
    return false;
  }
  return (
    existing.args.length === expected.args.length &&
    existing.args.every((item, idx) => item === expected.args[idx])
  );
};

const parseEntry = (raw: unknown): ClaudeChannelMcpEntry | undefined => {
  if (!isPlainObject(raw) || typeof raw.command !== 'string') {
    return undefined;
  }
  const args = Array.isArray(raw.args)
    ? raw.args.filter((item): item is string => typeof item === 'string')
    : [];
  return { args, command: raw.command };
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
): ClaudeChannelMcpEntry | undefined => {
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
  return parseEntry(mcpServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]);
};

export const detectClaudeChannelRegistration = (options: {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}): ClaudeChannelRegistration => {
  const home = resolveClaudeConfigHome(options.env, options.homeDir);
  const localPath = resolveClaudeTargetPath('local', options.cwd, home);
  const localEntry = readRegisteredEntryFromFile(localPath);
  if (localEntry !== undefined) {
    return {
      configured: true,
      entry: localEntry,
      path: localPath,
      scope: 'local',
    };
  }
  const userPath = resolveClaudeTargetPath('user', options.cwd, home);
  const userEntry = readRegisteredEntryFromFile(userPath);
  if (userEntry !== undefined) {
    return {
      configured: true,
      entry: userEntry,
      path: userPath,
      scope: 'user',
    };
  }
  return { configured: false };
};

const persistRemoteSettings = (
  env: NodeJS.ProcessEnv,
  remoteUrl: string,
  remoteToken: string | undefined
): Trails.Result<string, Trails.TrailsError> => {
  const loaded = readDispatchConfig(env);
  if (loaded.isErr()) {
    return loaded;
  }
  return writeDispatchConfig(
    {
      ...loaded.value,
      remoteUrl,
      ...(remoteToken === undefined ? {} : { remoteToken }),
    },
    env
  );
};

const resolveOptionalRemoteUrl = (
  rawUrl: string | undefined
): Trails.Result<string | undefined, Trails.ValidationError> => {
  if (rawUrl === undefined) {
    return Trails.Result.ok();
  }
  return validateSafeRemoteUrl(rawUrl);
};

const loadMergedMcpTarget = (
  targetPath: string,
  entry: ClaudeChannelMcpEntry
): Trails.Result<
  {
    changed: boolean;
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
  const alreadyEqual =
    symlinkCheck.value.exists &&
    entriesEqual(existingServers[DISPATCH_CLAUDE_CHANNEL_SERVER_NAME], entry);
  return Trails.Result.ok({
    changed: !alreadyEqual,
    fileMode: symlinkCheck.value.mode,
    merged: {
      ...existing,
      mcpServers: {
        ...existingServers,
        [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: entry,
      },
    },
  });
};

const maybeSaveRemoteConfig = (
  env: NodeJS.ProcessEnv,
  dryRun: boolean,
  normalizedRemoteUrl: string | undefined,
  remoteToken: string | undefined,
  saveRemote: boolean
): Trails.Result<
  { configPath?: string; savedRemoteConfig: boolean },
  Trails.TrailsError
> => {
  if (normalizedRemoteUrl === undefined || !saveRemote) {
    return Trails.Result.ok({ savedRemoteConfig: false });
  }
  if (dryRun) {
    return Trails.Result.ok({
      configPath: resolveDispatchConfigPath(env),
      savedRemoteConfig: false,
    });
  }
  const saved = persistRemoteSettings(env, normalizedRemoteUrl, remoteToken);
  if (saved.isErr()) {
    return saved;
  }
  return Trails.Result.ok({
    configPath: saved.value,
    savedRemoteConfig: true,
  });
};

export const setupClaudeMcpChannel = (
  options: SetupClaudeOptions = {}
): Trails.Result<SetupClaudeResult, Trails.TrailsError> => {
  const env = options.env ?? process.env;
  const scope: ClaudeSetupScope = options.scope ?? 'local';
  const cwd = resolve(options.cwd ?? process.cwd());
  const home = resolveClaudeConfigHome(env, options.homeDir);
  const dryRun = options.dryRun === true;

  const validatedRemote = resolveOptionalRemoteUrl(options.remoteUrl);
  if (validatedRemote.isErr()) {
    return validatedRemote;
  }
  const normalizedRemoteUrl = validatedRemote.value;
  const entry = buildClaudeChannelMcpEntry({
    command: options.command,
    observeOnly: options.observeOnly,
    remoteUrl: normalizedRemoteUrl,
  });
  const targetPath = resolveClaudeTargetPath(scope, cwd, home);
  const prepared = loadMergedMcpTarget(targetPath, entry);
  if (prepared.isErr()) {
    return prepared;
  }
  const { changed, fileMode, merged } = prepared.value;

  let written = false;
  if (!dryRun && changed) {
    const mode = fileMode ?? (scope === 'user' ? 0o600 : 0o644);
    try {
      writeJsonAtomic(targetPath, merged, mode);
      written = true;
    } catch (error) {
      return Trails.Result.err(
        new Trails.InternalError(
          `Could not write Claude MCP config at ${targetPath}: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  const remoteSaved = maybeSaveRemoteConfig(
    env,
    dryRun,
    normalizedRemoteUrl,
    options.remoteToken,
    options.saveRemote === true || options.remoteUrl !== undefined
  );
  if (remoteSaved.isErr()) {
    return remoteSaved;
  }
  const { configPath, savedRemoteConfig } = remoteSaved.value;

  return Trails.Result.ok({
    changed,
    ...(configPath === undefined ? {} : { configPath }),
    dryRun,
    entry,
    savedRemoteConfig,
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
      '  --remote <url>        Configure remote HTTP MCP URL (also saves remoteUrl to Dispatch config)',
      '  --token <token>       Save remote bearer token to 0600 ~/.config/dispatch/config.json (never .mcp.json)',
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
