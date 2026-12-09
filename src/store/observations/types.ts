import type { Result, TrailsError } from '@ontrails/core';

import type { NativeKey, Provider, RuntimeBinding } from '../identity/types.js';

export type ObservationActivity =
  | 'boundary'
  | 'interrupted'
  | 'unknown'
  | 'working';
export type ObservationCompletionState =
  | 'blocked'
  | 'done'
  | 'exited'
  | 'idle'
  | 'interrupted'
  | 'unknown'
  | 'working';
export type ObservationPresence = 'absent' | 'present' | 'unknown';
export type ObservationAttention = 'observed' | 'unknown';
export type ObservationHealth = 'degraded' | 'healthy';
export type ObservationEventKind = 'disconnect' | 'gap' | 'native' | 'rex';

export type ObservationGapReason =
  | 'disconnect'
  | 'malformed_record'
  | 'source_gap'
  | 'source_mutated'
  | 'source_replaced'
  | 'source_truncated'
  | 'unverified_rex_binding';

export type ObservationMetadata = Readonly<
  Record<string, boolean | number | string>
>;

export type ObservationEvent = Readonly<{
  byteEnd: number | null;
  byteStart: number | null;
  capturedAt: string;
  conversationId: string | null;
  eventName: string;
  kind: ObservationEventKind;
  metadata: ObservationMetadata;
  provider: Provider | null;
  recordHash: string | null;
  recordedAt: string;
  sequence: number;
  sourceGeneration: number | null;
  sourceId: number | null;
}>;

export type ObservationDimension<TState extends string> = Readonly<{
  capturedAt: string | null;
  lastKnownState: TState;
  sequence: number | null;
  state: TState;
}>;

export type ObservationProjection = Readonly<{
  activity: ObservationDimension<ObservationActivity>;
  attention: ObservationDimension<ObservationAttention> &
    Readonly<{ notificationType: string | null }>;
  completion: Readonly<{
    completionSeq: number;
    lastSeenCompletionSeq: number;
    state: ObservationCompletionState;
  }>;
  conversationId: string;
  freshness: Readonly<{
    ageMs: number | null;
    capturedAt: string | null;
    stale: boolean;
  }>;
  health: ObservationHealth;
  lastGapSequence: number | null;
  lastSequence: number;
  presence: ObservationDimension<ObservationPresence>;
  task: Readonly<{ state: 'unknown' }>;
}>;

export type ObservationSource = Readonly<{
  createdAt: string;
  id: number;
  key: string;
  path: string;
  profileKey: string;
  provider: Provider;
  stationId: string;
}>;

export type ObservationSourceGeneration = Readonly<{
  checkpointHash: string | null;
  createdAt: string;
  cursorOffset: number;
  device: string;
  generation: number;
  headFingerprint: string;
  inode: string;
  length: number;
  reason: string;
  sourceId: number;
}>;

export type ObservationSourceState = Readonly<{
  generation: ObservationSourceGeneration | null;
  source: ObservationSource;
}>;

export type NativeObservationEnvelope = Readonly<{
  captured_at: string;
  hook_event_name: string;
  schema_version: number;
  session_id: string;
  source: Exclude<Provider, 'antigravity'>;
}> &
  Readonly<Record<string, unknown>>;

export type RecordNativeObservationInput = Readonly<{
  envelope: NativeObservationEnvelope;
  nativeKey?: NativeKey;
  nativeConversationId?: string;
}>;

export type RecordGapInput = Readonly<{
  capturedAt: string;
  conversationId?: string;
  reason: ObservationGapReason;
  sourceId?: number;
}>;

export type RexObservationInput = Readonly<{
  corroborated: boolean;
  expectedGeneration: number;
  nativeKey: NativeKey;
  processPid: number;
  rexBlockId: string;
  rexInstanceId: string;
  rexServer: string;
  rexSessionId: string;
}>;

export type RexObservationResult = Readonly<{
  binding: RuntimeBinding | null;
  event: ObservationEvent;
  verified: boolean;
}>;

export type SourceRecordPosition = Readonly<{
  byteEnd: number;
  byteStart: number;
  checkpointHash: string;
  generation: number;
  length: number;
  recordHash: string;
  sourceId: number;
}>;

export interface ObservationTransaction {
  recordGap(input: RecordGapInput): Result<ObservationEvent, TrailsError>;
  recordNativeObservation(
    input: RecordNativeObservationInput
  ): Result<ObservationEvent, TrailsError>;
}

export type SourceRecordResult<TValue> = Readonly<{
  replayed: boolean;
  value: TValue;
}>;

export type TimelinePage = Readonly<{
  events: ObservationEvent[];
  nextAfterSequence: number | null;
  throughSequence: number;
}>;

export type ObservationStoreDependencies = Readonly<{
  clock: () => string;
  staleAfterMs: number;
}>;
