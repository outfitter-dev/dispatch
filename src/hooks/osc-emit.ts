import { createHash } from 'node:crypto';
import { closeSync, constants, openSync, writeSync } from 'node:fs';

import { isBlockingNotificationType } from '../store/observations/records.js';
import type { HookMetadata } from './legend.js';

const OSC7577_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;
const SESSION_ID_SAFE_PATTERN = /^[A-Za-z0-9_.:-]{4,128}$/;

export type Osc7501HookState =
  | 'blocked'
  | 'done'
  | 'error'
  | 'idle'
  | 'working';

export type Osc7501Descriptor = Readonly<{
  app: string;
  kind?: string;
  state: Osc7501HookState;
}>;

const mapNotificationKind = (notificationType: unknown): string => {
  if (notificationType === 'permission_prompt') {
    return 'permission';
  }
  if (notificationType === 'elicitation_dialog') {
    return 'input';
  }
  if (notificationType === 'auth_prompt') {
    return 'auth';
  }
  return 'attention';
};

export const mapHookToOsc7501 = (
  metadata: HookMetadata
): Osc7501Descriptor | null => {
  const app = typeof metadata.source === 'string' ? metadata.source : null;
  if (app === null) {
    return null;
  }
  const event = metadata.hook_event_name;
  if (
    event === 'UserPromptSubmit' ||
    event === 'PreToolUse' ||
    event === 'PostToolUse' ||
    event === 'PostToolUseFailure'
  ) {
    return { app, state: 'working' };
  }
  if (event === 'Notification') {
    if (!isBlockingNotificationType(metadata.notification_type)) {
      return null;
    }
    return {
      app,
      kind: mapNotificationKind(metadata.notification_type),
      state: 'blocked',
    };
  }
  if (event === 'Stop') {
    return { app, state: 'done' };
  }
  if (event === 'StopFailure' || event === 'Interrupt') {
    return { app, state: 'error' };
  }
  if (event === 'SessionStart' || event === 'SessionEnd') {
    return { app, state: 'idle' };
  }
  return null;
};

/**
 * Formats a Rex-compatible OSC 7501 program-status escape sequence using
 * colon-separated `key=value` fields terminated by ST (`ESC \`).
 */
export const formatOsc7501Sequence = (
  descriptor: Osc7501Descriptor
): string => {
  const fields = [`state=${descriptor.state}`, `app=${descriptor.app}`];
  if (descriptor.kind !== undefined && descriptor.kind.length > 0) {
    fields.push(`kind=${descriptor.kind}`);
  }
  return `\u001B]7501;${fields.join(':')}\u001B\\`;
};

const sha256Hex = (value: string): string =>
  createHash('sha256').update(value, 'utf-8').digest('hex');

const base64Utf8 = (value: string): string =>
  Buffer.from(value, 'utf-8').toString('base64');

export type Osc7577ResumeInput = Readonly<{
  argv: readonly string[];
  cwd?: string;
  pid: number;
  timeSec?: number;
  token: string;
}>;

/**
 * Formats a Rex-compatible OSC 7577 program-resume sequence authenticated with
 * the per-PTY `OSC7577_TOKEN` (`mac = SHA-256(body + ":" + token)`).
 */
export const formatOsc7577Sequence = (
  input: Osc7577ResumeInput
): string | null => {
  if (
    !OSC7577_TOKEN_PATTERN.test(input.token) ||
    !Number.isSafeInteger(input.pid) ||
    input.pid <= 0 ||
    input.argv.length === 0
  ) {
    return null;
  }
  const timeSec = input.timeSec ?? Math.floor(Date.now() / 1000);
  const encodedArgv = input.argv.map(base64Utf8).join(',');
  const fields = [`pid=${input.pid}`, `time=${timeSec}`, `argv=${encodedArgv}`];
  if (input.cwd !== undefined && input.cwd.length > 0) {
    fields.push(`cwd=${base64Utf8(input.cwd)}`);
  }
  const body = fields.join(':');
  const mac = sha256Hex(`${body}:${input.token}`);
  return `\u001B]7577;${body}:mac=${mac}\u001B\\`;
};

export const formatOsc7577ClearSequence = (input: {
  pid: number;
  timeSec?: number;
  token: string;
}): string | null => {
  if (
    !OSC7577_TOKEN_PATTERN.test(input.token) ||
    !Number.isSafeInteger(input.pid) ||
    input.pid <= 0
  ) {
    return null;
  }
  const timeSec = input.timeSec ?? Math.floor(Date.now() / 1000);
  const body = `pid=${input.pid}:time=${timeSec}:clear=1`;
  const mac = sha256Hex(`${body}:${input.token}`);
  return `\u001B]7577;${body}:mac=${mac}\u001B\\`;
};

export const buildHookResumeArgv = (
  metadata: HookMetadata
): readonly string[] | null => {
  const sessionId = metadata.session_id;
  if (
    typeof sessionId !== 'string' ||
    !SESSION_ID_SAFE_PATTERN.test(sessionId)
  ) {
    return null;
  }
  if (metadata.source === 'codex') {
    return ['codex', 'resume', sessionId];
  }
  if (metadata.source === 'claude') {
    return ['claude', '--resume', sessionId];
  }
  return null;
};

export type OscWriter = (sequence: string) => void;

const writeToControllingTty: OscWriter = (sequence) => {
  let fd: number | undefined;
  try {
    fd = openSync(
      '/dev/tty',
      // oxlint-disable-next-line no-bitwise -- POSIX open flags require bitwise OR.
      constants.O_WRONLY | constants.O_NOCTTY
    );
    writeSync(fd, Buffer.from(sequence, 'utf-8'));
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Fail-open close.
      }
    }
  }
};

export type EmitHookOscOptions = Readonly<{
  env?: Readonly<Record<string, string | undefined>>;
  pid?: number;
  timeSec?: number;
  writer?: OscWriter;
}>;

const resolveVerifiedProviderPid = (
  options: EmitHookOscOptions,
  env: Readonly<Record<string, string | undefined>>
): number | null => {
  if (
    options.pid !== undefined &&
    Number.isSafeInteger(options.pid) &&
    options.pid > 0
  ) {
    return options.pid;
  }
  const rawEnvPid = env.DISPATCH_OSC7577_PID;
  if (rawEnvPid !== undefined && /^\d+$/.test(rawEnvPid)) {
    const parsed = Number.parseInt(rawEnvPid, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
};

const buildOptionalOsc7577 = (
  metadata: HookMetadata,
  token: string,
  options: EmitHookOscOptions,
  env: Readonly<Record<string, string | undefined>>
): string | null => {
  const pid = resolveVerifiedProviderPid(options, env);
  if (pid === null) {
    return null;
  }
  if (metadata.hook_event_name === 'SessionEnd') {
    return formatOsc7577ClearSequence({
      pid,
      timeSec: options.timeSec,
      token,
    });
  }
  if (metadata.hook_event_name === 'SessionStart') {
    const argv = buildHookResumeArgv(metadata);
    if (argv !== null) {
      return formatOsc7577Sequence({
        argv,
        cwd: typeof metadata.cwd === 'string' ? metadata.cwd : undefined,
        pid,
        timeSec: options.timeSec,
        token,
      });
    }
  }
  return null;
};

/**
 * Emits OSC 7501 status transitions (and optional OSC 7577 resume records) for
 * providers that do not emit them natively. Always fail-open.
 */
export const emitHookOscForCapture = (
  metadata: HookMetadata,
  options: EmitHookOscOptions = {}
): readonly string[] => {
  const env = options.env ?? process.env;
  if (env.DISPATCH_EMIT_OSC === '0' || env.DISPATCH_NATIVE_OSC === '1') {
    return [];
  }
  const inRexPane = env.TERM_PROGRAM === 'rex' && Boolean(env.REX_BLOCK);
  if (env.DISPATCH_EMIT_OSC !== '1' && !inRexPane) {
    return [];
  }

  const sequences: string[] = [];
  const descriptor = mapHookToOsc7501(metadata);
  if (descriptor !== null) {
    sequences.push(formatOsc7501Sequence(descriptor));
  }

  const token = env.OSC7577_TOKEN;
  if (token !== undefined && env.DISPATCH_EMIT_OSC7577 === '1') {
    const osc7577 = buildOptionalOsc7577(metadata, token, options, env);
    if (osc7577 !== null) {
      sequences.push(osc7577);
    }
  }

  if (sequences.length === 0) {
    return sequences;
  }

  const writer = options.writer ?? writeToControllingTty;
  try {
    for (const sequence of sequences) {
      writer(sequence);
    }
  } catch {
    // Hook OSC emission must remain strictly fail-open.
  }
  return sequences;
};
