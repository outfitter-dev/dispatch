import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from '../identity/errors.js';
import type { Provider } from '../identity/types.js';
import type {
  NativeObservationEnvelope,
  RexObservationInput,
  SourceRecordPosition,
} from './types.js';

const tokenPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const supportedNativeEvents = new Set([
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

export const validProvider = (value: string): value is Provider =>
  value === 'claude' || value === 'codex';

export const validateToken = (
  value: string,
  label: string,
  maximum = 256
): Trails.Result<string, Trails.ValidationError> => {
  const trimmed = value.trim();
  const { byteLength } = new TextEncoder().encode(trimmed);
  return byteLength > 0 && byteLength <= maximum && tokenPattern.test(trimmed)
    ? Trails.Result.ok(trimmed)
    : Trails.Result.err(new Trails.ValidationError(`Invalid ${label}`));
};

export const validateTimestamp = (
  value: string
): Trails.Result<string, Trails.ValidationError> => {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/.exec(
      value
    );
  if (match === null) {
    return Trails.Result.err(new Trails.ValidationError('Invalid captured_at'));
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return Trails.Result.err(new Trails.ValidationError('Invalid captured_at'));
  }
  const canonical = new Date(parsed).toISOString();
  const inputSecond = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
  return canonical.slice(0, 19) === inputSecond
    ? Trails.Result.ok(canonical)
    : Trails.Result.err(new Trails.ValidationError('Invalid captured_at'));
};

export const validateNonNegativeInteger = (
  value: number,
  label: string
): Trails.Result<number, Trails.ValidationError> =>
  Number.isSafeInteger(value) && value >= 0
    ? Trails.Result.ok(value)
    : Trails.Result.err(new Trails.ValidationError(`Invalid ${label}`));

export const validatePath = (
  value: string
): Trails.Result<string, Trails.ValidationError> => {
  const { byteLength } = new TextEncoder().encode(value);
  for (const character of value) {
    const point = character.codePointAt(0);
    if (point !== undefined && (point < 32 || point === 127)) {
      return Trails.Result.err(
        new Trails.ValidationError('Invalid source path')
      );
    }
  }
  return value.length > 0 && byteLength <= 4096
    ? Trails.Result.ok(value)
    : Trails.Result.err(new Trails.ValidationError('Invalid source path'));
};

export const validateNativeEnvelope = (
  envelope: NativeObservationEnvelope
): Trails.Result<string, IdentityStoreError> => {
  if (!validProvider(envelope.source)) {
    return Trails.Result.err(new Trails.ValidationError('Invalid provider'));
  }
  const session = validateToken(envelope.session_id, 'native session ID');
  if (session.isErr()) {
    return session;
  }
  if (!supportedNativeEvents.has(envelope.hook_event_name)) {
    return Trails.Result.err(
      new Trails.ValidationError('Invalid native event name')
    );
  }
  const timestamp = validateTimestamp(envelope.captured_at);
  if (timestamp.isErr()) {
    return timestamp;
  }
  if (
    !Number.isSafeInteger(envelope.schema_version) ||
    envelope.schema_version < 1
  ) {
    return Trails.Result.err(
      new Trails.ValidationError('Invalid native schema version')
    );
  }
  return Trails.Result.ok(timestamp.value);
};

export const validateSourceRecordPosition = (
  position: SourceRecordPosition
): Trails.Result<void, IdentityStoreError> => {
  const values: readonly (readonly [number, string])[] = [
    [position.sourceId, 'source ID'],
    [position.generation, 'source generation'],
    [position.byteStart, 'record byte start'],
    [position.byteEnd, 'record byte end'],
    [position.length, 'source length'],
  ];
  for (const [value, label] of values) {
    const valid = validateNonNegativeInteger(value, label);
    if (valid.isErr()) {
      return valid;
    }
  }
  if (
    position.sourceId < 1 ||
    position.generation < 1 ||
    position.byteEnd <= position.byteStart ||
    position.length < position.byteEnd
  ) {
    return Trails.Result.err(
      new Trails.ValidationError('Invalid source record bounds')
    );
  }
  const hash = validateToken(position.recordHash, 'record hash');
  if (hash.isErr()) {
    return hash;
  }
  const checkpoint = validateToken(
    position.checkpointHash,
    'source checkpoint hash'
  );
  return checkpoint.isErr() ? checkpoint : Trails.Result.ok();
};

export const validateRexInput = (
  input: RexObservationInput
): Trails.Result<void, IdentityStoreError> => {
  const expected = validateNonNegativeInteger(
    input.expectedGeneration,
    'expected binding generation'
  );
  if (expected.isErr()) {
    return expected;
  }
  if (!Number.isSafeInteger(input.processPid) || input.processPid < 1) {
    return Trails.Result.err(new Trails.ValidationError('Invalid process PID'));
  }
  const nativeConversationId = validateToken(
    input.nativeKey.nativeConversationId,
    'native conversation ID'
  );
  if (nativeConversationId.isErr()) {
    return nativeConversationId;
  }
  const profileKey = validateToken(
    input.nativeKey.profileKey,
    'profile key',
    128
  );
  if (profileKey.isErr()) {
    return profileKey;
  }
  const values: readonly (readonly [string, string])[] = [
    [input.rexServer, 'Rex server'],
    [input.rexInstanceId, 'Rex instance ID'],
    [input.rexSessionId, 'Rex session ID'],
    [input.rexBlockId, 'Rex block ID'],
  ];
  for (const [value, label] of values) {
    const valid = validateToken(value, label);
    if (valid.isErr()) {
      return valid;
    }
  }
  return Trails.Result.ok();
};
