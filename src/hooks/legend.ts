import { hooks, readHookPayload } from '@skillset/legend/hooks';
import type { HookFieldReading } from '@skillset/legend/hooks';
import { payloads } from '@skillset/legend/payloads';

export type HookProvider = 'claude' | 'codex';
export type HookMetadata = Readonly<Record<string, boolean | string>>;

/**
 * Curated observational hook events Dispatch Next subscribes to.
 *
 * Invasive or high-frequency native events (such as WorktreeCreate or display
 * hooks) are intentionally excluded; each provider registers only the events
 * in this list that exist in the pinned `@skillset/legend/hooks` inventory.
 */
export const OBSERVED_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'StopFailure',
  'Interrupt',
  'Notification',
] as const;

const HOOK_PROVIDERS: readonly HookProvider[] = ['claude', 'codex'];

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const MAX_IDENTIFIER_BYTES = 256;
const MAX_PATH_BYTES = 4096;
const encoder = new TextEncoder();

const encodedByteLength = (value: string): number =>
  encoder.encode(value).byteLength;

const isSafeIdentifier = (value: string): boolean =>
  encodedByteLength(value) <= MAX_IDENTIFIER_BYTES &&
  identifierPattern.test(value);

const isSafePath = (value: string): boolean =>
  value.length > 0 && encodedByteLength(value) <= MAX_PATH_BYTES;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const collectLegendSupportedEvents = (
  provider: HookProvider
): ReadonlySet<string> => {
  const names = new Set<string>(Object.keys(hooks.providers[provider].events));
  for (const field of Object.values(payloads.fields)) {
    const scope = field?.providers[provider].events;
    if (scope === undefined) {
      continue;
    }
    const scopedNames = 'only' in scope ? scope.only : scope.except;
    for (const eventName of scopedNames) {
      names.add(eventName);
    }
  }
  return names;
};

const supportedEventsByProvider: Readonly<
  Record<HookProvider, ReadonlySet<string>>
> = {
  claude: collectLegendSupportedEvents('claude'),
  codex: collectLegendSupportedEvents('codex'),
};

const legendFieldValues = (
  fieldId: string,
  providers: readonly HookProvider[]
): string[] => {
  const field = payloads.fields[fieldId];
  if (field === undefined) {
    return [];
  }
  const values: string[] = [];
  for (const provider of providers) {
    const providerValues = field.providers[provider].values;
    if (providerValues !== undefined) {
      values.push(...providerValues);
    }
  }
  return values;
};

const knownSessionStartSourcesByProvider: Readonly<
  Record<HookProvider, ReadonlySet<string>>
> = {
  claude: new Set([
    ...legendFieldValues('sessionStartSource', ['claude']),
    'other',
  ]),
  codex: new Set([
    ...legendFieldValues('sessionStartSource', ['codex']),
    'other',
  ]),
};

const knownSessionEndReasonsByProvider: Readonly<
  Record<HookProvider, ReadonlySet<string>>
> = {
  claude: new Set([
    ...legendFieldValues('sessionEndReason', ['claude']),
    'completed',
  ]),
  codex: new Set([
    ...legendFieldValues('sessionEndReason', ['codex']),
    'completed',
  ]),
};

const knownPermissionModes = new Set<string>([
  ...legendFieldValues('permissionMode', HOOK_PROVIDERS),
  // Additional documented/observed Claude and Codex permission modes not yet enumerated in legend values.
  'auto',
  'delegate',
  'manual',
  'never',
  'on-failure',
  'on-request',
  'untrusted',
]);

const knownNotificationTypesByProvider: Readonly<
  Record<HookProvider, ReadonlySet<string>>
> = {
  claude: new Set([
    ...legendFieldValues('notificationType', ['claude']),
    // Locally observed Claude notification types beyond the initial legend value list.
    'agent_completed',
    'agent_needs_input',
    'elicitation_url_dialog',
    'plugin_notification',
    'quota_auto_resume_disabled',
    'quota_auto_resume_fired',
    'quota_auto_resume_stale',
  ]),
  codex: new Set(legendFieldValues('notificationType', ['codex'])),
};

const TOKEN_IDENTIFIER_FIELDS = [
  'conversationId',
  'turnId',
  'agentId',
  'agentType',
  'toolName',
  'toolUseId',
  'model',
] as const;

const PATH_FIELDS = ['cwd', 'transcriptPath'] as const;

const collectNativeFieldNames = (
  fieldIds: readonly string[]
): readonly string[] => {
  const names = new Set<string>();
  for (const fieldId of fieldIds) {
    const field = payloads.fields[fieldId];
    if (field === undefined) {
      continue;
    }
    for (const provider of HOOK_PROVIDERS) {
      for (const nativeField of field.providers[provider].nativeFields) {
        names.add(nativeField);
      }
    }
  }
  return [...names].toSorted();
};

export const HOOK_IDENTIFIER_FIELDS: readonly string[] =
  collectNativeFieldNames([
    'agentId',
    'agentType',
    'model',
    'toolName',
    'toolUseId',
    'turnId',
  ]);

export const HOOK_ENUM_FIELDS = [
  'native_source',
  'notification_type',
  'permission_mode',
  'reason',
] as const;

export const HOOK_PATH_FIELDS: readonly string[] =
  collectNativeFieldNames(PATH_FIELDS);

export const isLegendNativeHookEvent = (
  provider: HookProvider,
  eventName: string
): boolean => Object.hasOwn(hooks.providers[provider].events, eventName);

export const registeredHookEvents = (
  provider: HookProvider
): readonly string[] =>
  OBSERVED_HOOK_EVENTS.filter((eventName) =>
    isLegendNativeHookEvent(provider, eventName)
  );

export const supportedHookEvents = (
  provider: HookProvider
): ReadonlySet<string> => supportedEventsByProvider[provider];

export const isSupportedHookEvent = (
  provider: HookProvider,
  eventName: string
): boolean => supportedEventsByProvider[provider].has(eventName);

const readKnownEnum = (
  reading: HookFieldReading | undefined,
  rawPayload: Record<string, unknown>,
  knownValues: ReadonlySet<string>
): string | undefined => {
  if (reading === undefined) {
    return undefined;
  }
  if (reading.status === 'read' && typeof reading.value === 'string') {
    return knownValues.has(reading.value) ? reading.value : 'unknown';
  }
  if (
    reading.status === 'invalid' &&
    typeof rawPayload[reading.nativeField] === 'string'
  ) {
    return 'unknown';
  }
  return undefined;
};

const assignValidatedStrings = (
  metadata: Record<string, boolean | string>,
  fields: Readonly<Record<string, HookFieldReading | undefined>>,
  fieldIds: readonly string[],
  isValid: (value: string) => boolean
): void => {
  for (const fieldId of fieldIds) {
    const field = fields[fieldId];
    if (
      field?.status === 'read' &&
      typeof field.value === 'string' &&
      isValid(field.value)
    ) {
      metadata[field.nativeField] = field.value;
    }
  }
};

const assignKnownEnums = (
  metadata: Record<string, boolean | string>,
  fields: Readonly<Record<string, HookFieldReading | undefined>>,
  rawPayload: Record<string, unknown>,
  source: HookProvider
): void => {
  const enumMappings: readonly (readonly [
    string,
    string,
    ReadonlySet<string>,
  ])[] = [
    [
      'sessionStartSource',
      'native_source',
      knownSessionStartSourcesByProvider[source],
    ],
    ['sessionEndReason', 'reason', knownSessionEndReasonsByProvider[source]],
    ['permissionMode', 'permission_mode', knownPermissionModes],
    [
      'notificationType',
      'notification_type',
      knownNotificationTypesByProvider[source],
    ],
  ];
  for (const [legendField, metadataKey, knownValues] of enumMappings) {
    const value = readKnownEnum(fields[legendField], rawPayload, knownValues);
    if (value !== undefined) {
      metadata[metadataKey] = value;
    }
  }
};

/**
 * Sanitize a raw provider hook stdin payload using `@skillset/legend/hooks`
 * (`readHookPayload` with `{ content: false }`).
 *
 * Text fields such as `prompt` and `last_assistant_message` are withheld by
 * default, out-of-scope fields are ignored, and unrecognized enum/event strings
 * normalize to `'unknown'`.
 */
export const sanitizeLegendHookPayload = (
  payload: unknown,
  source: HookProvider
): HookMetadata | null => {
  if (!isRecord(payload)) {
    return null;
  }
  const reading = readHookPayload(source, payload, { content: false });
  if (!reading.ok) {
    return null;
  }

  const metadata: Record<string, boolean | string> = { source };
  const hookEventName = readKnownEnum(
    reading.fields.eventName,
    payload,
    supportedEventsByProvider[source]
  );
  if (hookEventName !== undefined) {
    metadata.hook_event_name = hookEventName;
  }

  assignValidatedStrings(
    metadata,
    reading.fields,
    TOKEN_IDENTIFIER_FIELDS,
    isSafeIdentifier
  );
  assignValidatedStrings(metadata, reading.fields, PATH_FIELDS, isSafePath);
  assignKnownEnums(metadata, reading.fields, payload, source);

  const { stopHookActive } = reading.fields;
  if (
    stopHookActive?.status === 'read' &&
    typeof stopHookActive.value === 'boolean'
  ) {
    metadata.stop_hook_active = stopHookActive.value;
  }

  return metadata;
};
