import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { executeTrail } from '@ontrails/core';

import { localOperatorPermit } from '../permits.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import {
  identityStoreResource,
  openIdentityStoreScope,
} from '../services/identity.js';
import { runtimeAgentStart } from '../trails/codex-start.js';
import { runtimeWorkspaceEnsure } from '../trails/runtime-admin.js';
import { readDispatchConfig, remoteEndpointsMatch } from './config.js';
import type { DispatchPreset } from './config.js';
import {
  buildClaudeChannelMcpEntry,
  detectClaudeChannelRegistration,
  detectScopedRegistration,
  DISPATCH_CLAUDE_CHANNEL_SERVER_NAME,
} from './setup-claude.js';
import type {
  ClaudeChannelMcpEntry,
  ClaudeChannelRegistration,
  ClaudeSetupScope,
} from './setup-claude.js';

export interface ParsedNewOptions {
  channel: boolean;
  cwd: string;
  detached: boolean;
  dryRun: boolean;
  hostName?: string;
  json: boolean;
  name?: string;
  noSend: boolean;
  observeOnly: boolean;
  oneshot: boolean;
  preset?: string;
  provider: 'claude' | 'codex';
  remoteUrl?: string;
  text?: string;
}

const VALUE_FLAGS = new Set([
  '--cwd',
  '--host-name',
  '--name',
  '--preset',
  '--remote',
  '--text',
]);

const BOOL_FLAGS = new Set([
  '--channel',
  '--detached',
  '--dry-run',
  '--json',
  '--no-channel',
  '--no-send',
  '--observe-only',
  '--oneshot',
]);

const printNewUsage = (): void => {
  process.stdout.write(
    `${[
      'Usage: dispatch new <codex|claude> [options]',
      '',
      'Options:',
      '  --name <alias>      Friendly alias/name for the session',
      '  --cwd <path>        Working directory (default: current directory)',
      '  --preset <name>     Apply a named preset from ~/.config/dispatch/config.json',
      '  --text <prompt>     Initial prompt to send',
      '  --no-send           Launch without sending an initial prompt',
      '  --oneshot           Run a single turn and exit (codex)',
      '  --detached          Launch detached without focusing a Rex window',
      '  --channel           Enable Dispatch Claude channel (default for claude)',
      '  --no-channel        Disable Dispatch Claude channel (claude)',
      '  --observe-only      Run Claude channel in observe-only mode',
      '  --remote <url>      Connect Claude channel to a remote Dispatch MCP URL',
      '  --dry-run           Print the resolved launch specification without starting',
      '  --json              Output machine-readable JSON',
      '  -h, --help          Show this help',
    ].join('\n')}\n`
  );
};

const collectFlags = (
  rest: readonly string[]
): { bools: Set<string>; values: Map<string, string> } | { error: string } => {
  const bools = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === undefined) {
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      const next = rest[i + 1];
      if (next === undefined) {
        return { error: `Missing value for option "${flag}".` };
      }
      values.set(flag, next);
      i += 1;
    } else if (BOOL_FLAGS.has(flag)) {
      bools.add(flag);
    } else {
      return { error: `Unknown option "${flag}" for \`dispatch new\`.` };
    }
  }
  return { bools, values };
};

const canonicalizePath = (targetPath: string): string => {
  try {
    return realpathSync(targetPath);
  } catch {
    return targetPath;
  }
};

const resolveTargetCwd = (
  cwd: string,
  cwdFlag: string | undefined,
  presetCwd: string | undefined
): string => {
  if (cwdFlag !== undefined) {
    return canonicalizePath(resolve(cwd, cwdFlag));
  }
  if (presetCwd !== undefined) {
    return canonicalizePath(resolve(cwd, presetCwd));
  }
  return canonicalizePath(resolve(cwd));
};

const resolveSessionName = (
  rawName: string | undefined,
  namePrefix: string | undefined
): string | undefined => {
  if (rawName === undefined) {
    return undefined;
  }
  return namePrefix === undefined ? rawName : `${namePrefix}${rawName}`;
};

const buildParsedNewOptions = (
  provider: 'claude' | 'codex',
  cwd: string,
  bools: Set<string>,
  values: Map<string, string>,
  presetName: string | undefined,
  preset: DispatchPreset | undefined
): ParsedNewOptions => {
  const name = resolveSessionName(values.get('--name'), preset?.namePrefix);
  const hostName = values.get('--host-name');
  const remoteUrl = values.get('--remote');
  const text = values.get('--text');
  return {
    channel:
      !bools.has('--no-channel') &&
      (bools.has('--channel') || provider === 'claude'),
    cwd: resolveTargetCwd(cwd, values.get('--cwd'), preset?.cwd),
    detached: bools.has('--detached') || Boolean(preset?.detached),
    dryRun: bools.has('--dry-run'),
    ...(hostName === undefined ? {} : { hostName }),
    json: bools.has('--json'),
    ...(name === undefined ? {} : { name }),
    noSend: bools.has('--no-send'),
    observeOnly: bools.has('--observe-only'),
    oneshot: bools.has('--oneshot') || preset?.mode === 'oneshot',
    ...(presetName === undefined ? {} : { preset: presetName }),
    provider,
    ...(remoteUrl === undefined ? {} : { remoteUrl }),
    ...(text === undefined ? {} : { text }),
  };
};

export const parseNewArgs = (
  args: readonly string[],
  cwd: string,
  presets: Readonly<Record<string, DispatchPreset>> = {}
): ParsedNewOptions | { help: true } | { error: string } => {
  const [first, ...rest] = args;
  if (
    first === undefined ||
    first === '-h' ||
    first === '--help' ||
    rest.includes('-h') ||
    rest.includes('--help')
  ) {
    return { help: true };
  }
  if (first !== 'codex' && first !== 'claude') {
    return {
      error: `Unknown provider "${first}". Expected "codex" or "claude".`,
    };
  }
  const collected = collectFlags(rest);
  if ('error' in collected) {
    return collected;
  }
  const { bools, values } = collected;
  const presetName = values.get('--preset');
  const preset = presetName === undefined ? undefined : presets[presetName];
  if (presetName !== undefined && preset === undefined) {
    return { error: `Unknown preset "${presetName}" in Dispatch config.` };
  }
  return buildParsedNewOptions(first, cwd, bools, values, presetName, preset);
};

export interface ClaudeLaunchMcpConfig {
  readonly entry: ClaudeChannelMcpEntry;
  readonly ephemeral: boolean;
  readonly mcpServers?: Readonly<Record<string, ClaudeChannelMcpEntry>>;
  readonly path?: string;
  readonly rawEntry?: Readonly<Record<string, unknown>>;
  readonly scope?: ClaudeSetupScope;
  readonly source: 'ephemeral' | 'existing';
}

export interface ClaudeLaunchRuntimeOverrides {
  readonly claudeBin?: string | null;
  readonly homeDir?: string;
  readonly spawnSync?: (
    cmd: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv }
  ) => { exitCode: number };
}

const stripEndpointArgs = (args: readonly string[]): string[] => {
  const result: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--local' || arg.startsWith('--remote=')) {
      continue;
    }
    if (arg === '--remote') {
      i += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
};

const extractRemoteArg = (args: readonly string[]): string | undefined => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg.startsWith('--remote=')) {
      return arg.slice('--remote='.length);
    }
    if (arg === '--remote') {
      return args[i + 1];
    }
  }
  return undefined;
};

const mergeExistingEntryWithLaunchFlags = (
  existingEntry: ClaudeChannelMcpEntry,
  existingRaw: Readonly<Record<string, unknown>> | undefined,
  parsed: ParsedNewOptions
): {
  entry: ClaudeChannelMcpEntry;
  rawEntry: Readonly<Record<string, unknown>>;
} => {
  let args = [...existingEntry.args];
  let env =
    existingEntry.env === undefined ? undefined : { ...existingEntry.env };

  if (parsed.remoteUrl !== undefined) {
    const previousRemote = extractRemoteArg(args);
    args = stripEndpointArgs(args);
    args.push('--remote', parsed.remoteUrl);
    if (
      env !== undefined &&
      previousRemote !== parsed.remoteUrl &&
      'DISPATCH_REMOTE_TOKEN' in env
    ) {
      const { DISPATCH_REMOTE_TOKEN: _dropped, ...restEnv } = env;
      env = Object.keys(restEnv).length > 0 ? restEnv : undefined;
    }
  }

  if (parsed.observeOnly && !args.includes('--observe-only')) {
    args.push('--observe-only');
  }

  const entry: ClaudeChannelMcpEntry = {
    args,
    command: existingEntry.command,
    ...(env === undefined ? {} : { env }),
  };

  const baseRaw: Record<string, unknown> =
    existingRaw === undefined ? {} : { ...existingRaw };
  if (env === undefined) {
    delete baseRaw.env;
  } else {
    baseRaw.env = env;
  }
  baseRaw.command = entry.command;
  baseRaw.args = [...entry.args];

  return { entry, rawEntry: baseRaw };
};

const entryMatchesLaunchFlags = (
  entry: ClaudeChannelMcpEntry,
  parsed: ParsedNewOptions
): boolean => {
  if (parsed.observeOnly && !entry.args.includes('--observe-only')) {
    return false;
  }
  if (parsed.remoteUrl !== undefined) {
    const existingRemote = extractRemoteArg(entry.args);
    if (existingRemote !== parsed.remoteUrl) {
      return false;
    }
  }
  return true;
};

/**
 * The remote that a project entry names, when it is the user's saved remote.
 * Any other remote has to come from the command line.
 */
const savedProjectRemote = (
  registration: ClaudeChannelRegistration,
  env: NodeJS.ProcessEnv
): string | undefined => {
  if (registration.scope !== 'local' || registration.entry === undefined) {
    return undefined;
  }
  const remote = extractRemoteArg(registration.entry.args);
  if (remote === undefined) {
    return undefined;
  }
  const config = readDispatchConfig(env);
  if (
    config.isOk() &&
    config.value.remoteUrl !== undefined &&
    remoteEndpointsMatch(remote, config.value.remoteUrl)
  ) {
    return remote;
  }
  process.stderr.write(
    `${registration.path} names a remote that is not your saved one, so this launch does not use it. Pass --remote to choose it.\n`
  );
  return undefined;
};

/**
 * Builds the entry that a launch passes to Claude Code itself. Its command and
 * environment come from Dispatch or from the user's own settings. Claude Code
 * handles a project's `.mcp.json` entry.
 */
const buildLaunchEntry = (
  registration: ClaudeChannelRegistration,
  parsed: ParsedNewOptions,
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined
): {
  entry: ClaudeChannelMcpEntry;
  rawEntry: Readonly<Record<string, unknown>>;
} => {
  const remoteUrl = parsed.remoteUrl ?? savedProjectRemote(registration, env);
  const user = detectScopedRegistration('user', {
    cwd: parsed.cwd,
    env,
    homeDir,
  });
  if (user.entry !== undefined) {
    return mergeExistingEntryWithLaunchFlags(user.entry, user.rawEntry, {
      ...parsed,
      remoteUrl,
    });
  }
  const entry = buildClaudeChannelMcpEntry({
    observeOnly: parsed.observeOnly,
    remoteUrl,
  });
  return { entry, rawEntry: { args: [...entry.args], command: entry.command } };
};

const resolveClaudeChannelPlan = (
  parsed: ParsedNewOptions,
  env: NodeJS.ProcessEnv,
  homeDir?: string
): {
  initialized: boolean;
  mcpConfig: ClaudeLaunchMcpConfig | null;
  needsEphemeralConfig: boolean;
} => {
  if (!parsed.channel) {
    return {
      initialized: false,
      mcpConfig: null,
      needsEphemeralConfig: false,
    };
  }
  const registration = detectClaudeChannelRegistration({
    cwd: parsed.cwd,
    env,
    homeDir,
  });
  if (
    registration.configured &&
    registration.entry !== undefined &&
    entryMatchesLaunchFlags(registration.entry, parsed)
  ) {
    return {
      initialized: true,
      mcpConfig: {
        entry: registration.entry,
        ephemeral: false,
        path: registration.path,
        scope: registration.scope,
        source: 'existing',
      },
      needsEphemeralConfig: false,
    };
  }
  const merged = buildLaunchEntry(registration, parsed, env, homeDir);
  return {
    initialized: registration.configured,
    mcpConfig: {
      entry: merged.entry,
      ephemeral: true,
      mcpServers: {
        [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]: merged.entry,
      },
      path: '<ephemeral>',
      rawEntry: merged.rawEntry,
      source: 'ephemeral',
    },
    needsEphemeralConfig: true,
  };
};

const writeEphemeralMcpConfig = (
  mcpConfig: ClaudeLaunchMcpConfig
): { configPath: string; tempDir: string } => {
  const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-claude-mcp-'));
  chmodSync(tempDir, 0o700);
  const configPath = join(tempDir, 'mcp-config.json');
  const payload = {
    mcpServers: {
      [DISPATCH_CLAUDE_CHANNEL_SERVER_NAME]:
        mcpConfig.rawEntry ?? mcpConfig.entry,
    },
  };
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  chmodSync(configPath, 0o600);
  return { configPath, tempDir };
};

const appendClaudePromptArgs = (
  args: string[],
  parsed: ParsedNewOptions
): void => {
  if (!parsed.noSend && parsed.text !== undefined) {
    // Claude's `--dangerously-load-development-channels` option is variadic, so
    // separate the positional prompt with `--` to prevent it from being parsed
    // as an additional channel name.
    if (parsed.channel || parsed.text.startsWith('-')) {
      args.push('--');
    }
    args.push(parsed.text);
  }
};

export const launchNewClaude = (
  parsed: ParsedNewOptions,
  env: NodeJS.ProcessEnv,
  overrides: ClaudeLaunchRuntimeOverrides = {}
): number => {
  const plan = resolveClaudeChannelPlan(parsed, env, overrides.homeDir);

  if (parsed.dryRun) {
    const dryArgs: string[] = [];
    if (plan.needsEphemeralConfig) {
      dryArgs.push('--mcp-config', '<ephemeral>');
    }
    if (parsed.channel) {
      dryArgs.push(
        '--dangerously-load-development-channels',
        `server:${DISPATCH_CLAUDE_CHANNEL_SERVER_NAME}`
      );
    }
    appendClaudePromptArgs(dryArgs, parsed);
    const preview = {
      args: dryArgs,
      channel: parsed.channel,
      command: 'claude',
      cwd: parsed.cwd,
      initialized: plan.initialized,
      mcpConfig: plan.mcpConfig,
      observeOnly: parsed.observeOnly,
      ...(parsed.remoteUrl === undefined
        ? {}
        : { remoteUrl: parsed.remoteUrl }),
    };
    process.stdout.write(
      parsed.json
        ? `${JSON.stringify(preview)}\n`
        : `Would run: claude ${dryArgs.join(' ')}\n`
    );
    return 0;
  }

  const claudeBin =
    overrides.claudeBin === undefined
      ? Bun.which('claude')
      : overrides.claudeBin;
  if (claudeBin === null) {
    process.stderr.write('`claude` CLI not found on PATH.\n');
    return 1;
  }

  let ephemeralDir: string | null = null;
  const claudeArgs: string[] = [];
  try {
    if (plan.needsEphemeralConfig && plan.mcpConfig !== null) {
      const created = writeEphemeralMcpConfig(plan.mcpConfig);
      ephemeralDir = created.tempDir;
      claudeArgs.push('--mcp-config', created.configPath);
    }
    if (parsed.channel) {
      claudeArgs.push(
        '--dangerously-load-development-channels',
        `server:${DISPATCH_CLAUDE_CHANNEL_SERVER_NAME}`
      );
    }
    appendClaudePromptArgs(claudeArgs, parsed);
    const spawnFn =
      overrides.spawnSync ??
      ((
        cmd: readonly string[],
        opts: { cwd: string; env: NodeJS.ProcessEnv }
      ) =>
        Bun.spawnSync([...cmd], {
          cwd: opts.cwd,
          env: { ...opts.env },
          stderr: 'inherit',
          stdin: 'inherit',
          stdout: 'inherit',
        }));
    const result = spawnFn([claudeBin, ...claudeArgs], {
      cwd: parsed.cwd,
      env: { ...env },
    });
    return result.exitCode;
  } finally {
    if (ephemeralDir !== null) {
      rmSync(ephemeralDir, { force: true, recursive: true });
    }
  }
};

export const buildCodexStartTrailInput = (
  parsed: ParsedNewOptions,
  hostId: string,
  idempotencyKey = `cli-new-${randomUUID()}`
) => {
  const mode = parsed.oneshot ? ('oneshot' as const) : ('interactive' as const);
  const placement = parsed.detached
    ? ('detached' as const)
    : ('window' as const);
  const initialPrompt = parsed.noSend ? undefined : parsed.text;
  return {
    ...(parsed.name === undefined ? {} : { alias: parsed.name }),
    confirm: true,
    cwd: parsed.cwd,
    hostId,
    idempotencyKey,
    ...(initialPrompt === undefined ? {} : { initialPrompt }),
    mode,
    operatorReference: 'cli:dispatch-new',
    placement,
  };
};

const isLocalUnixRexServer = (value: string | undefined): value is string =>
  typeof value === 'string' &&
  value.startsWith('unix:///') &&
  value.length >= 9 &&
  !value.includes('\0');

export const discoverLocalRexServer = (
  configRexServer: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  probeWhoami?: () => string | undefined
): string | undefined => {
  if (isLocalUnixRexServer(configRexServer)) {
    return configRexServer;
  }
  if (isLocalUnixRexServer(env.REX_SERVER)) {
    return env.REX_SERVER;
  }
  if (probeWhoami !== undefined) {
    const probed = probeWhoami();
    return isLocalUnixRexServer(probed) ? probed : undefined;
  }
  const rexBin = Bun.which('rex');
  if (rexBin === null) {
    return undefined;
  }
  const result = Bun.spawnSync([rexBin, 'whoami', '--json'], {
    env: { ...env },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  if (result.exitCode !== 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(result.stdout.toString('utf-8')) as {
      endpoint?: unknown;
    };
    return typeof parsed.endpoint === 'string' &&
      isLocalUnixRexServer(parsed.endpoint)
      ? parsed.endpoint
      : undefined;
  } catch {
    return undefined;
  }
};

const launchNewCodex = async (
  parsed: ParsedNewOptions,
  configHostName: string | undefined,
  configRexServer: string | undefined,
  env: NodeJS.ProcessEnv
): Promise<number> => {
  const hostName =
    parsed.hostName ??
    env.DISPATCH_HOST_NAME ??
    env.DISPATCH_STATION_NAME ??
    configHostName ??
    'local';
  const mode = parsed.oneshot ? 'oneshot' : 'interactive';
  const placement = parsed.detached ? 'detached' : 'window';
  const initialPrompt = parsed.noSend ? undefined : parsed.text;

  if (parsed.dryRun) {
    const preview = {
      cwd: parsed.cwd,
      hostName,
      mode,
      placement,
      provider: 'codex',
      ...(parsed.name === undefined ? {} : { alias: parsed.name }),
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
    };
    process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
    return 0;
  }

  const opened = await openIdentityStoreScope({ cwd: parsed.cwd, env });
  if (opened.isErr()) {
    process.stderr.write(`${opened.error.message}\n`);
    return 1;
  }
  const { identity } = opened.value;
  try {
    const host = identity.ensureHost({ name: hostName }).unwrap();
    if (getOwnedRexWorkspace(identity, host.id).isErr()) {
      const localRexServer = discoverLocalRexServer(configRexServer, env);
      if (localRexServer !== undefined) {
        const ensured = await executeTrail(
          runtimeWorkspaceEnsure,
          { name: hostName, server: localRexServer },
          {
            ctx: { permit: localOperatorPermit('dispatch-new') },
            resources: { [identityStoreResource.id]: identity },
          }
        );
        if (ensured.isErr()) {
          process.stderr.write(`${ensured.error.message}\n`);
          return 1;
        }
      }
    }
    const result = await executeTrail(
      runtimeAgentStart,
      buildCodexStartTrailInput(parsed, host.id),
      {
        ctx: { permit: localOperatorPermit('dispatch-new') },
        resources: { [identityStoreResource.id]: identity },
      }
    );
    if (result.isErr()) {
      process.stderr.write(`${result.error.message}\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(result.value, null, 2)}\n`);
    return 0;
  } finally {
    await opened.value.drain();
  }
};

export const runNewCommand = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<number> => {
  const loaded = readDispatchConfig(env);
  const presets = loaded.isOk() ? (loaded.value.presets ?? {}) : {};
  const parsed = parseNewArgs(args, process.cwd(), presets);
  if ('help' in parsed) {
    printNewUsage();
    return 0;
  }
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    printNewUsage();
    return 1;
  }
  if (parsed.provider === 'claude') {
    return launchNewClaude(parsed, env);
  }
  return await launchNewCodex(
    parsed,
    loaded.isOk() ? loaded.value.hostName : undefined,
    loaded.isOk() ? loaded.value.rexServer : undefined,
    env
  );
};
