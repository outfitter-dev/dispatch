import type { Provider } from '../store/identity/types.js';
import type { NativeObservationEnvelope } from '../store/observations/types.js';
import { validateTimestamp } from '../store/observations/validation.js';

export type ParsedHookRecord = Readonly<{
  envelope: NativeObservationEnvelope | null;
  provider: Provider | null;
}>;

const identifierFields = [
  'agent_id',
  'agent_type',
  'prompt_id',
  'tool_name',
  'tool_use_id',
  'turn_id',
] as const;
const enumFields = [
  'native_source',
  'notification_type',
  'permission_mode',
  'reason',
] as const;
const pathFields = ['cwd', 'transcript_path'] as const;
const commonEvents = new Set([
  'PreToolUse',
  'PostToolUse',
  'SessionEnd',
  'SessionStart',
  'Stop',
  'UserPromptSubmit',
]);
const claudeEvents = new Set([
  'Notification',
  'PostToolUseFailure',
  'StopFailure',
]);
const allowedKeys = new Set([
  'captured_at',
  'hook_event_name',
  'schema_version',
  'session_id',
  'source',
  'stop_hook_active',
  ...identifierFields,
  ...enumFields,
  ...pathFields,
]);
const tokenPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const encoder = new TextEncoder();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isBoundedToken = (value: unknown): value is string =>
  typeof value === 'string' &&
  encoder.encode(value).byteLength <= 256 &&
  tokenPattern.test(value);

const hasControlCharacter = (value: string): boolean => {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 32 || codePoint === 127)) {
      return true;
    }
  }
  return false;
};

const isBoundedString = (value: unknown, maximum: number): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  encoder.encode(value).byteLength <= maximum &&
  !hasControlCharacter(value);

const decodeJsonObject = (
  bytes: Uint8Array
): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    );
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const hasValidRequiredFields = (
  value: Record<string, unknown>
): value is Record<string, unknown> &
  Pick<
    NativeObservationEnvelope,
    | 'captured_at'
    | 'hook_event_name'
    | 'schema_version'
    | 'session_id'
    | 'source'
  > => {
  if (value.source !== 'claude' && value.source !== 'codex') {
    return false;
  }
  const eventSupported =
    typeof value.hook_event_name === 'string' &&
    (commonEvents.has(value.hook_event_name) ||
      (value.source === 'claude'
        ? claudeEvents.has(value.hook_event_name)
        : value.hook_event_name === 'Interrupt'));
  return (
    value.schema_version === 1 &&
    isBoundedToken(value.session_id) &&
    isBoundedToken(value.hook_event_name) &&
    eventSupported &&
    typeof value.captured_at === 'string' &&
    validateTimestamp(value.captured_at).isOk()
  );
};

const hasValidOptionalFields = (value: Record<string, unknown>): boolean =>
  identifierFields.every(
    (field) => value[field] === undefined || isBoundedToken(value[field])
  ) &&
  enumFields.every(
    (field) => value[field] === undefined || isBoundedToken(value[field])
  ) &&
  pathFields.every(
    (field) => value[field] === undefined || isBoundedString(value[field], 4096)
  ) &&
  (value.stop_hook_active === undefined ||
    typeof value.stop_hook_active === 'boolean');

export const parseHookRecord = (bytes: Uint8Array): ParsedHookRecord => {
  const parsed = decodeJsonObject(bytes);
  const provider =
    parsed?.source === 'claude' || parsed?.source === 'codex'
      ? parsed.source
      : null;
  if (
    parsed === null ||
    Object.keys(parsed).some((key) => !allowedKeys.has(key)) ||
    !hasValidRequiredFields(parsed) ||
    !hasValidOptionalFields(parsed)
  ) {
    return { envelope: null, provider };
  }
  const metadata: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (parsed[key] !== undefined) {
      metadata[key] = parsed[key];
    }
  }
  return {
    envelope: {
      ...metadata,
      captured_at: parsed.captured_at,
      hook_event_name: parsed.hook_event_name,
      schema_version: parsed.schema_version,
      session_id: parsed.session_id,
      source: parsed.source,
    },
    provider,
  };
};
