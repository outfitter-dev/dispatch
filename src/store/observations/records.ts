import type {
  ObservationActivity,
  ObservationAttention,
  ObservationCompletionState,
  ObservationEvent,
  ObservationEventKind,
  ObservationMetadata,
  ObservationPresence,
  ObservationProjection,
  ObservationSource,
  ObservationSourceGeneration,
} from './types.js';
import type { Provider } from '../identity/types.js';

export interface EventRow {
  byte_end: number | null;
  byte_start: number | null;
  captured_at: string;
  conversation_id: string | null;
  event_name: string;
  kind: ObservationEventKind;
  metadata_json: string;
  provider: Provider | null;
  record_hash: string | null;
  recorded_at: string;
  sequence: number;
  source_generation: number | null;
  source_id: number | null;
}

export interface ProjectionRow {
  activity: ObservationActivity;
  activity_at: string | null;
  activity_sequence: number | null;
  attention: ObservationAttention;
  attention_at: string | null;
  attention_notification_type: string | null;
  attention_sequence: number | null;
  completion_seq: number;
  conversation_id: string;
  degraded_at: string | null;
  health: 'degraded' | 'healthy';
  last_gap_sequence: number | null;
  last_observed_at: string | null;
  last_seen_completion_seq: number;
  last_sequence: number;
  presence: ObservationPresence;
  presence_at: string | null;
  presence_sequence: number | null;
}

export interface SourceRow {
  created_at: string;
  id: number;
  path: string;
  profile_key: string;
  provider: Provider;
  source_key: string;
  host_id: string;
}

export interface SourceGenerationRow {
  checkpoint_hash: string | null;
  created_at: string;
  cursor_offset: number;
  device: string;
  generation: number;
  head_fingerprint: string;
  inode: string;
  length: number;
  reason: string;
  source_id: number;
}

const parseMetadata = (value: string): ObservationMetadata => {
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const metadata: Record<string, boolean | number | string> = {};
  for (const [key, item] of Object.entries(parsed)) {
    if (
      typeof item === 'boolean' ||
      typeof item === 'number' ||
      typeof item === 'string'
    ) {
      metadata[key] = item;
    }
  }
  return metadata;
};

export const eventFromRow = (row: EventRow): ObservationEvent => ({
  byteEnd: row.byte_end,
  byteStart: row.byte_start,
  capturedAt: row.captured_at,
  conversationId: row.conversation_id,
  eventName: row.event_name,
  kind: row.kind,
  metadata: parseMetadata(row.metadata_json),
  provider: row.provider,
  recordHash: row.record_hash,
  recordedAt: row.recorded_at,
  sequence: row.sequence,
  sourceGeneration: row.source_generation,
  sourceId: row.source_id,
});

export const sourceFromRow = (row: SourceRow): ObservationSource => ({
  createdAt: row.created_at,
  hostId: row.host_id,
  id: row.id,
  key: row.source_key,
  path: row.path,
  profileKey: row.profile_key,
  provider: row.provider,
});

export const sourceGenerationFromRow = (
  row: SourceGenerationRow
): ObservationSourceGeneration => ({
  checkpointHash: row.checkpoint_hash,
  createdAt: row.created_at,
  cursorOffset: row.cursor_offset,
  device: row.device,
  generation: row.generation,
  headFingerprint: row.head_fingerprint,
  inode: row.inode,
  length: row.length,
  reason: row.reason,
  sourceId: row.source_id,
});

const effectiveState = <TState extends string>(
  value: TState,
  unknown: TState,
  staleOrDegraded: boolean
): TState => (staleOrDegraded ? unknown : value);

const evidenceIsNewer = (
  candidateAt: string | null,
  candidateSequence: number | null,
  evidenceAt: string | null,
  evidenceSequence: number | null
): boolean => {
  if (candidateAt === null || candidateSequence === null) {
    return false;
  }
  if (evidenceAt === null || evidenceSequence === null) {
    return true;
  }
  return (
    candidateAt > evidenceAt ||
    (candidateAt === evidenceAt && candidateSequence > evidenceSequence)
  );
};

const evidenceIsStale = (
  capturedAt: string | null,
  nowMs: number,
  staleAfterMs: number
): boolean =>
  capturedAt === null ||
  Math.max(0, nowMs - Date.parse(capturedAt)) > staleAfterMs;

const BLOCKING_NOTIFICATION_TYPES = new Set([
  'auth_prompt',
  'elicitation_dialog',
  'permission_prompt',
]);

/**
 * Distinguishes actionable blocking notifications (permission/elicitation/auth)
 * from informational notices (such as `agent_completed`) so informational
 * events remain observed attention without marking a session blocked.
 */
export const isBlockingNotificationType = (
  notificationType: unknown
): boolean =>
  typeof notificationType === 'string' &&
  BLOCKING_NOTIFICATION_TYPES.has(notificationType);

const computeCompletionState = (input: {
  activityState: ObservationActivity;
  attentionNewerThanActivity: boolean;
  attentionNotificationType: string | null;
  attentionState: ObservationAttention;
  completionSeq: number;
  degraded: boolean;
  lastSeenCompletionSeq: number;
  presenceState: ObservationPresence;
  stale: boolean;
}): ObservationCompletionState => {
  if (input.degraded || input.stale) {
    return 'unknown';
  }
  if (
    input.attentionState === 'observed' &&
    input.attentionNewerThanActivity &&
    isBlockingNotificationType(input.attentionNotificationType)
  ) {
    return 'blocked';
  }
  if (input.activityState === 'working') {
    return 'working';
  }
  if (input.activityState === 'interrupted') {
    return 'interrupted';
  }
  // A newer lifecycle event already masks older activity and attention.
  // A delayed SessionEnd must not make a newer active turn safe to stop.
  if (input.presenceState === 'absent') {
    return 'exited';
  }
  if (input.completionSeq > input.lastSeenCompletionSeq) {
    return 'done';
  }
  if (input.presenceState === 'present' || input.activityState === 'boundary') {
    return 'idle';
  }
  return 'unknown';
};

export const projectionFromRow = (
  row: ProjectionRow,
  nowMs: number,
  staleAfterMs: number
): ObservationProjection => {
  const observedMs =
    row.last_observed_at === null ? null : Date.parse(row.last_observed_at);
  const ageMs = observedMs === null ? null : Math.max(0, nowMs - observedMs);
  const stale = ageMs === null || ageMs > staleAfterMs;
  const degraded = row.health === 'degraded';
  const presenceNewerThanActivity = evidenceIsNewer(
    row.presence_at,
    row.presence_sequence,
    row.activity_at,
    row.activity_sequence
  );
  const presenceNewerThanAttention = evidenceIsNewer(
    row.presence_at,
    row.presence_sequence,
    row.attention_at,
    row.attention_sequence
  );
  const attentionNewerThanActivity = evidenceIsNewer(
    row.attention_at,
    row.attention_sequence,
    row.activity_at,
    row.activity_sequence
  );
  const activityState = effectiveState(
    row.activity,
    'unknown',
    degraded ||
      evidenceIsStale(row.activity_at, nowMs, staleAfterMs) ||
      presenceNewerThanActivity
  );
  const attentionState = effectiveState(
    row.attention,
    'unknown',
    degraded ||
      evidenceIsStale(row.attention_at, nowMs, staleAfterMs) ||
      presenceNewerThanAttention
  );
  const presenceState = effectiveState(
    row.presence,
    'unknown',
    degraded || evidenceIsStale(row.presence_at, nowMs, staleAfterMs)
  );
  return {
    activity: {
      capturedAt: row.activity_at,
      lastKnownState: row.activity,
      sequence: row.activity_sequence,
      state: activityState,
    },
    attention: {
      capturedAt: row.attention_at,
      lastKnownState: row.attention,
      notificationType: row.attention_notification_type,
      sequence: row.attention_sequence,
      state: attentionState,
    },
    completion: {
      completionSeq: row.completion_seq,
      lastSeenCompletionSeq: row.last_seen_completion_seq,
      state: computeCompletionState({
        activityState,
        attentionNewerThanActivity,
        attentionNotificationType: row.attention_notification_type,
        attentionState,
        completionSeq: row.completion_seq,
        degraded,
        lastSeenCompletionSeq: row.last_seen_completion_seq,
        presenceState,
        stale,
      }),
    },
    conversationId: row.conversation_id,
    freshness: {
      ageMs,
      capturedAt: row.last_observed_at,
      stale,
    },
    health: row.health,
    lastGapSequence: row.last_gap_sequence,
    lastSequence: row.last_sequence,
    presence: {
      capturedAt: row.presence_at,
      lastKnownState: row.presence,
      sequence: row.presence_sequence,
      state: presenceState,
    },
    task: { state: 'unknown' },
  };
};
