import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import { executeTrail } from '@ontrails/core';

import { identityStoreResource } from '../services/identity.js';
import { runtimeAgentStart } from '../trails/codex-start.js';
import { readDispatchConfig } from './config.js';
import type { DispatchPreset } from './config.js';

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

const resolveTargetCwd = (
  cwd: string,
  cwdFlag: string | undefined,
  presetCwd: string | undefined
): string => {
  if (cwdFlag !== undefined) {
    return resolve(cwd, cwdFlag);
  }
  if (presetCwd !== undefined) {
    return resolve(cwd, presetCwd);
  }
  return resolve(cwd);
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

const launchNewClaude = (
  parsed: ParsedNewOptions,
  env: NodeJS.ProcessEnv
): number => {
  const claudeArgs: string[] = [];
  if (parsed.channel) {
    claudeArgs.push(
      '--dangerously-load-development-channels',
      'server:dispatch-channel'
    );
  }
  if (!parsed.noSend && parsed.text !== undefined) {
    claudeArgs.push(parsed.text);
  }
  if (parsed.dryRun) {
    const preview = {
      args: claudeArgs,
      channel: parsed.channel,
      command: 'claude',
      cwd: parsed.cwd,
      observeOnly: parsed.observeOnly,
      ...(parsed.remoteUrl === undefined
        ? {}
        : { remoteUrl: parsed.remoteUrl }),
    };
    process.stdout.write(
      parsed.json
        ? `${JSON.stringify(preview)}\n`
        : `Would run: claude ${claudeArgs.join(' ')}\n`
    );
    return 0;
  }
  const claudeBin = Bun.which('claude');
  if (claudeBin === null) {
    process.stderr.write('`claude` CLI not found on PATH.\n');
    return 1;
  }
  const result = Bun.spawnSync([claudeBin, ...claudeArgs], {
    cwd: parsed.cwd,
    env: { ...env },
    stderr: 'inherit',
    stdin: 'inherit',
    stdout: 'inherit',
  });
  return result.exitCode;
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

const launchNewCodex = async (
  parsed: ParsedNewOptions,
  configHostName: string | undefined,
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

  const opened = await identityStoreResource.create({
    config: undefined,
    cwd: parsed.cwd,
    env,
    workspaceRoot: parsed.cwd,
  });
  if (opened.isErr()) {
    process.stderr.write(`${opened.error.message}\n`);
    return 1;
  }
  const identity = opened.value;
  try {
    const host = identity.ensureHost({ name: hostName }).unwrap();
    const result = await executeTrail(
      runtimeAgentStart,
      buildCodexStartTrailInput(parsed, host.id),
      { resources: { [identityStoreResource.id]: identity } }
    );
    if (result.isErr()) {
      process.stderr.write(`${result.error.message}\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(result.value, null, 2)}\n`);
    return 0;
  } finally {
    await identityStoreResource.dispose?.(identity);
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
    env
  );
};
