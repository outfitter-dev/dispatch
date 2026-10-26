import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';

export const MAX_HOOK_INPUT_BYTES = 256 * 1024;
export const HOOK_INPUT_TIMEOUT_MS = 750;

const identifierFields = [
  'session_id',
  'turn_id',
  'prompt_id',
  'tool_use_id',
  'agent_id',
  'agent_type',
] as const;

const supportedEvents = new Set([
  'Interrupt',
  'Notification',
  'PostToolUse',
  'PostToolUseFailure',
  'PreToolUse',
  'SessionEnd',
  'SessionStart',
  'Stop',
  'StopFailure',
  'UserPromptSubmit',
]);
const knownNativeSources = new Set([
  'clear',
  'compact',
  'fork',
  'other',
  'resume',
  'startup',
]);
const knownReasons = new Set([
  'clear',
  'completed',
  'logout',
  'other',
  'prompt_input_exit',
  'resume',
]);
const knownPermissionModes = new Set([
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'default',
  'delegate',
  'dontAsk',
  'manual',
  'never',
  'on-failure',
  'on-request',
  'plan',
  'untrusted',
]);
const knownNotificationTypes = new Set([
  'agent_completed',
  'agent_needs_input',
  'auth_success',
  'elicitation_complete',
  'elicitation_dialog',
  'elicitation_response',
  'elicitation_url_dialog',
  'idle_prompt',
  'permission_prompt',
  'plugin_notification',
  'quota_auto_resume_disabled',
  'quota_auto_resume_fired',
  'quota_auto_resume_stale',
]);

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const MAX_IDENTIFIER_BYTES = 256;
const MAX_PATH_BYTES = 4096;

export type HookSource = 'claude' | 'codex';
export type HookMetadata = Readonly<Record<string, boolean | string>>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const encodedByteLength = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

const hasControlCharacter = (value: string): boolean => {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 32 || codePoint === 127)) {
      return true;
    }
  }
  return false;
};

const sanitizeIdentifier = (value: unknown): string | undefined =>
  typeof value === 'string' &&
  encodedByteLength(value) <= MAX_IDENTIFIER_BYTES &&
  identifierPattern.test(value)
    ? value
    : undefined;

const sanitizePath = (value: unknown): string | undefined =>
  typeof value === 'string' &&
  value.length > 0 &&
  encodedByteLength(value) <= MAX_PATH_BYTES &&
  !hasControlCharacter(value)
    ? value
    : undefined;

const sanitizeKnownValue = (
  value: unknown,
  knownValues: ReadonlySet<string>
): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  return knownValues.has(value) ? value : 'unknown';
};

export const sanitizeHookPayload = (
  payload: unknown,
  source: HookSource
): HookMetadata | null => {
  if (!isObject(payload)) {
    return null;
  }

  const metadata: Record<string, boolean | string> = { source };
  const nativeSource = sanitizeKnownValue(payload.source, knownNativeSources);
  if (nativeSource !== undefined) {
    metadata.native_source = nativeSource;
  }
  for (const field of identifierFields) {
    const value = sanitizeIdentifier(payload[field]);
    if (value !== undefined) {
      metadata[field] = value;
    }
  }
  const hookEventName = sanitizeKnownValue(
    payload.hook_event_name,
    supportedEvents
  );
  if (hookEventName !== undefined) {
    metadata.hook_event_name = hookEventName;
  }
  const toolName = sanitizeIdentifier(payload.tool_name);
  if (toolName !== undefined) {
    metadata.tool_name = toolName;
  }
  const cwd = sanitizePath(payload.cwd);
  if (cwd !== undefined) {
    metadata.cwd = cwd;
  }
  const transcriptPath = sanitizePath(payload.transcript_path);
  if (transcriptPath !== undefined) {
    metadata.transcript_path = transcriptPath;
  }
  const reason = sanitizeKnownValue(payload.reason, knownReasons);
  if (reason !== undefined) {
    metadata.reason = reason;
  }
  const permissionMode = sanitizeKnownValue(
    payload.permission_mode,
    knownPermissionModes
  );
  if (permissionMode !== undefined) {
    metadata.permission_mode = permissionMode;
  }
  const notificationType = sanitizeKnownValue(
    payload.notification_type,
    knownNotificationTypes
  );
  if (notificationType !== undefined) {
    metadata.notification_type = notificationType;
  }
  if (typeof payload.stop_hook_active === 'boolean') {
    metadata.stop_hook_active = payload.stop_hook_active;
  }
  return metadata;
};

type HookRecordWriter = (fileDescriptor: number, value: Uint8Array) => number;

export const appendHookRecord = (
  stateDirectory: string,
  record: Readonly<Record<string, unknown>>,
  now = new Date(),
  writer: HookRecordWriter = writeSync
): boolean => {
  let fileDescriptor: number | undefined;
  try {
    mkdirSync(stateDirectory, { mode: 0o700, recursive: true });
    const state = lstatSync(stateDirectory);
    if (!state.isDirectory() || state.isSymbolicLink()) {
      return false;
    }
    chmodSync(stateDirectory, 0o700);
    const day = now.toISOString().slice(0, 10);
    const path = `${stateDirectory}/${day}.jsonl`;
    fileDescriptor = openSync(
      path,
      // oxlint-disable-next-line no-bitwise -- Node combines open flags this way.
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW,
      0o600
    );
    const file = fstatSync(fileDescriptor);
    if (!file.isFile()) {
      return false;
    }
    fchmodSync(fileDescriptor, 0o600);
    const framedRecord = new TextEncoder().encode(
      `\n${JSON.stringify(record)}\n`
    );
    return writer(fileDescriptor, framedRecord) === framedRecord.byteLength;
  } catch {
    return false;
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor);
      } catch {
        // Hook capture is deliberately fail-open.
      }
    }
  }
};

export const readBoundedHookInput = async (
  stream: ReadableStream<Uint8Array>,
  timeoutMs = HOOK_INPUT_TIMEOUT_MS
): Promise<string | null> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const read = async (): Promise<string | null> => {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      byteLength += result.value.byteLength;
      if (byteLength > MAX_HOOK_INPUT_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(result.value);
    }

    const input = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      input.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(input);
  };

  // oxlint-disable-next-line promise/avoid-new -- This timer must be cleared after fast reads.
  const timedOut = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), timeoutMs);
  });

  try {
    const result = await Promise.race([read(), timedOut]);
    if (result === null) {
      await reader.cancel().catch(() => null);
    }
    return result;
  } catch {
    return null;
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
    reader.releaseLock();
  }
};
