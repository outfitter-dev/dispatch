import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

export type Osc7501State =
  | 'blocked'
  | 'clear'
  | 'done'
  | 'error'
  | 'idle'
  | 'working';

export type Osc7501AttentionKind = 'auth' | 'permission' | 'question';

export type Osc7501Record = Readonly<{
  app?: string;
  id?: string;
  kind?: Osc7501AttentionKind;
  msg?: string;
  progress?: number;
  state: Osc7501State;
  title?: string;
}>;

export type Osc7501ChildInput = Readonly<{
  attention: Osc7501AttentionKind | null;
  id: string;
  label?: string;
  msg?: string;
  progress?: number | null;
  state: Exclude<Osc7501State, 'clear'>;
}>;

export type Osc7577ResumeInput = Readonly<{
  argv: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  pid: number;
  timeSeconds?: number;
  token?: string;
}>;

export type Osc7577ClearInput = Readonly<{
  env?: Readonly<Record<string, string | undefined>>;
  pid: number;
  timeSeconds?: number;
  token?: string;
}>;

export type Osc7577EmissionOutcome = Readonly<{
  emitted: boolean;
  reason: 'invalid_argv' | 'invalid_cwd' | 'missing_token' | 'signed';
  sequence: string | null;
}>;

const ESC = '\u001B';
const ST = `${ESC}\\`;
const MAX_DECODED_TEXT_BYTES = 192;
const MAX_ID_LENGTH = 128;
const MAX_ID_SEGMENTS = 8;
const MAX_SEGMENT_LENGTH = 32;
const MAX_APP_LENGTH = 32;

const C0_MAX_CODE = 31;
const DEL_CODE = 127;
const C1_MAX_CODE = 159;

const stripControlCharacters = (value: string): string => {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const isC0 = code <= C0_MAX_CODE;
    const isDelOrC1 = code >= DEL_CODE && code <= C1_MAX_CODE;
    out += isC0 || isDelOrC1 ? ' ' : char;
  }
  return out.replaceAll(/\s+/g, ' ').trim();
};

const truncateUtf8Bytes = (value: string, maxBytes: number): string => {
  if (Buffer.byteLength(value, 'utf-8') <= maxBytes) {
    return value;
  }
  let out = '';
  let bytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, 'utf-8');
    if (bytes + charBytes > maxBytes) {
      break;
    }
    out += char;
    bytes += charBytes;
  }
  return out;
};

const encodeOsc7501Text = (value: string): string | null => {
  const cleaned = stripControlCharacters(value);
  if (cleaned.length === 0) {
    return null;
  }
  const bounded = truncateUtf8Bytes(cleaned, MAX_DECODED_TEXT_BYTES);
  return Buffer.from(bounded, 'utf-8').toString('base64');
};

/**
 * Sanitizes an identifier to Rex's OSC 7501 hierarchical id grammar:
 * `segment ("/" segment)*`, each segment `[A-Za-z0-9_.+-]{1,32}`,
 * at most 8 segments and 128 bytes total.
 */
export const sanitizeOsc7501Id = (rawId: string): string => {
  const segments = rawId
    .split('/')
    .map((segment) =>
      segment
        .replaceAll(/[^A-Za-z0-9_.+-]+/g, '-')
        .replaceAll(/^-+|-+$/g, '')
        .slice(0, MAX_SEGMENT_LENGTH)
    )
    .filter((segment) => segment.length > 0)
    .slice(0, MAX_ID_SEGMENTS);

  if (segments.length === 0) {
    return 'agent';
  }

  let result = '';
  for (const segment of segments) {
    const next = result.length === 0 ? segment : `${result}/${segment}`;
    if (next.length > MAX_ID_LENGTH) {
      break;
    }
    result = next;
  }
  return result.length > 0 ? result : 'agent';
};

const sanitizeAppName = (rawApp: string): string | null => {
  const cleaned = rawApp
    .replaceAll(/[^A-Za-z0-9_.+-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, MAX_APP_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
};

/** Formats one colon-separated Rex OSC 7501 sequence terminated with ST. */
export const formatOsc7501 = (record: Osc7501Record): string => {
  const pairs: string[] = [];

  if (record.id !== undefined) {
    pairs.push(`id=${sanitizeOsc7501Id(record.id)}`);
  }

  pairs.push(`state=${record.state}`);

  if (record.state === 'blocked' && record.kind !== undefined) {
    pairs.push(`kind=${record.kind}`);
  }

  if (record.app !== undefined && record.id === undefined) {
    const app = sanitizeAppName(record.app);
    if (app !== null) {
      pairs.push(`app=${app}`);
    }
  }

  if (
    record.progress !== undefined &&
    (record.state === 'working' || record.state === 'blocked')
  ) {
    const clamped = Math.max(0, Math.min(100, Math.round(record.progress)));
    pairs.push(`progress=${clamped}`);
  }

  if (record.title !== undefined) {
    const encoded = encodeOsc7501Text(record.title);
    if (encoded !== null) {
      pairs.push(`title=${encoded}`);
    }
  }

  if (record.msg !== undefined) {
    const encoded = encodeOsc7501Text(record.msg);
    if (encoded !== null) {
      pairs.push(`msg=${encoded}`);
    }
  }

  return `${ESC}]7501;${pairs.join(':')}${ST}`;
};

const deriveRootState = (
  children: readonly Osc7501ChildInput[]
): Exclude<Osc7501State, 'clear'> => {
  // Keep root state working when siblings are actively working while child
  // records individually report blocked/error states so Rex surfaces both.
  if (children.some((child) => child.state === 'working')) {
    return 'working';
  }
  if (children.some((child) => child.state === 'blocked')) {
    return 'blocked';
  }
  if (children.some((child) => child.state === 'error')) {
    return 'error';
  }
  if (children.some((child) => child.state === 'done')) {
    return 'done';
  }
  return 'idle';
};

export type DashboardOsc7501Plan = Readonly<{
  activeChildIds: readonly string[];
  rootState: Exclude<Osc7501State, 'clear'>;
  sequences: readonly string[];
}>;

/**
 * Builds the root Dispatch OSC 7501 record plus hierarchical child records for
 * each managed/observed agent, clearing any previously emitted child IDs that
 * left the active roster.
 */
export const buildDashboardOsc7501 = (
  children: readonly Osc7501ChildInput[],
  previousChildIds: ReadonlySet<string> = new Set(),
  options: Readonly<{ app?: string; rootMessage?: string }> = {}
): DashboardOsc7501Plan => {
  const app = options.app ?? 'dispatch';
  const rootState = deriveRootState(children);
  const blockedChild = children.find((child) => child.state === 'blocked');
  const rootKind =
    rootState === 'blocked'
      ? (blockedChild?.attention ?? undefined)
      : undefined;

  const sequences: string[] = [
    formatOsc7501({
      app,
      kind: rootKind,
      msg: options.rootMessage,
      state: rootState,
    }),
  ];

  const activeChildIds: string[] = [];
  const activeSet = new Set<string>();

  for (const child of children) {
    const sanitizedId = sanitizeOsc7501Id(child.id);
    if (activeSet.has(sanitizedId)) {
      continue;
    }
    activeSet.add(sanitizedId);
    activeChildIds.push(sanitizedId);
    sequences.push(
      formatOsc7501({
        id: sanitizedId,
        kind:
          child.state === 'blocked'
            ? (child.attention ?? undefined)
            : undefined,
        msg: child.msg,
        progress: child.progress ?? undefined,
        state: child.state,
        title: child.label,
      })
    );
  }

  for (const previousId of previousChildIds) {
    if (!activeSet.has(previousId)) {
      sequences.push(formatOsc7501({ id: previousId, state: 'clear' }));
    }
  }

  return {
    activeChildIds,
    rootState,
    sequences,
  };
};

const isValidOsc7577Executable = (executable: string): boolean => {
  if (executable.length === 0 || executable.includes('\0')) {
    return false;
  }
  if (isAbsolute(executable)) {
    return true;
  }
  // OSC 7577 forbids relative paths with path separators (e.g. `./run.sh`).
  return !executable.includes('/') && !executable.includes('\\');
};

const computeOsc7577Mac = (body: string, token: string): string =>
  createHash('sha256').update(`${body}:${token}`, 'utf-8').digest('hex');

const resolveOsc7577Token = (
  token: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined
): string | null => {
  const resolved = token ?? env?.OSC7577_TOKEN;
  if (resolved === undefined || resolved.length === 0) {
    return null;
  }
  return resolved;
};

/**
 * Formats a signed OSC 7577 self-resume sequence using `OSC7577_TOKEN`.
 * Safely omits emission (`sequence: null`) when the token is absent, and never
 * leaks the token in the returned metadata.
 */
export const formatOsc7577Resume = (
  input: Osc7577ResumeInput
): Osc7577EmissionOutcome => {
  const token = resolveOsc7577Token(input.token, input.env);
  if (token === null) {
    return { emitted: false, reason: 'missing_token', sequence: null };
  }
  const [executable] = input.argv;
  if (
    executable === undefined ||
    !isValidOsc7577Executable(executable) ||
    input.argv.some((arg) => arg.includes('\0'))
  ) {
    return { emitted: false, reason: 'invalid_argv', sequence: null };
  }
  if (
    input.cwd !== undefined &&
    (!isAbsolute(input.cwd) || input.cwd.includes('\0'))
  ) {
    return { emitted: false, reason: 'invalid_cwd', sequence: null };
  }
  const timeSeconds = input.timeSeconds ?? Math.floor(Date.now() / 1000);
  const encodedArgv = input.argv
    .map((arg) => Buffer.from(arg, 'utf-8').toString('base64'))
    .join(',');
  const parts = [
    `pid=${Math.trunc(input.pid)}`,
    `time=${Math.trunc(timeSeconds)}`,
    `argv=${encodedArgv}`,
  ];
  if (input.cwd !== undefined) {
    parts.push(`cwd=${Buffer.from(input.cwd, 'utf-8').toString('base64')}`);
  }
  const body = parts.join(':');
  const mac = computeOsc7577Mac(body, token);
  return {
    emitted: true,
    reason: 'signed',
    sequence: `${ESC}]7577;${body}:mac=${mac}${ST}`,
  };
};

/** Formats a signed OSC 7577 clear sequence for clean shutdown. */
export const formatOsc7577Clear = (
  input: Osc7577ClearInput
): Osc7577EmissionOutcome => {
  const token = resolveOsc7577Token(input.token, input.env);
  if (token === null) {
    return { emitted: false, reason: 'missing_token', sequence: null };
  }
  const timeSeconds = input.timeSeconds ?? Math.floor(Date.now() / 1000);
  const body = `pid=${Math.trunc(input.pid)}:time=${Math.trunc(timeSeconds)}:clear=1`;
  const mac = computeOsc7577Mac(body, token);
  return {
    emitted: true,
    reason: 'signed',
    sequence: `${ESC}]7577;${body}:mac=${mac}${ST}`,
  };
};
