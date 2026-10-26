import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { sanitizeHookPayload } from '../../hooks/capture.js';
import type { IdentityStoreError } from '../identity/errors.js';
import type { IdentityStore } from '../identity/store.js';
import type { NativeKey, Provider } from '../identity/types.js';
import { eventFromRow } from './records.js';
import type { EventRow } from './records.js';
import type { ObservationProjectionRepository } from './projections.js';
import type { ObservationSourceRepository } from './sources.js';
import type {
  ObservationEvent,
  ObservationGapReason,
  ObservationMetadata,
  ObservationSource,
  ObservationTransaction,
  RecordGapInput,
  RecordNativeObservationInput,
} from './types.js';
import {
  validateNativeEnvelope,
  validateTimestamp,
  validateToken,
} from './validation.js';

export const EVENT_SELECT = `SELECT
  sequence, conversation_id, source_id, source_generation, byte_start,
  byte_end, record_hash, kind, event_name, provider, captured_at,
  recorded_at, metadata_json
  FROM observation_events`;

export type EventProvenance = Readonly<{
  byteEnd: number;
  byteStart: number;
  generation: number;
  recordHash: string;
  sourceId: number;
}>;

const sourceNativeKey = (
  source: ObservationSource,
  nativeConversationId: string
): NativeKey => ({
  nativeConversationId,
  profileKey: source.profileKey,
  provider: source.provider,
  stationId: source.stationId,
});

const validGapReasons: ReadonlySet<ObservationGapReason> = new Set([
  'disconnect',
  'malformed_record',
  'source_gap',
  'source_mutated',
  'source_replaced',
  'source_truncated',
  'unverified_rex_binding',
]);

export class ObservationJournal {
  private readonly clockTimestamp: () => string;
  private readonly database: Database;
  private readonly identityStore: IdentityStore;
  private readonly projections: ObservationProjectionRepository;
  private readonly sources: ObservationSourceRepository;

  constructor(
    database: Database,
    identityStore: IdentityStore,
    projections: ObservationProjectionRepository,
    sources: ObservationSourceRepository,
    clockTimestamp: () => string
  ) {
    this.database = database;
    this.identityStore = identityStore;
    this.projections = projections;
    this.sources = sources;
    this.clockTimestamp = clockTimestamp;
  }

  sourceTransaction(
    source: ObservationSource,
    provenance: EventProvenance
  ): ObservationTransaction {
    return {
      recordGap: (input) =>
        this.recordGap({ ...input, sourceId: source.id }, provenance),
      recordNativeObservation: (input) =>
        this.recordNative(input, source, provenance),
    };
  }

  recordNative(
    input: RecordNativeObservationInput,
    source: ObservationSource | null,
    provenance: EventProvenance | null
  ): Trails.Result<ObservationEvent, IdentityStoreError> {
    const validated = validateNativeEnvelope(input.envelope);
    if (validated.isErr()) {
      return validated;
    }
    const nativeConversationId =
      input.nativeConversationId ?? input.envelope.session_id;
    const nativeId = validateToken(
      nativeConversationId,
      'native conversation ID'
    );
    if (nativeId.isErr()) {
      return nativeId;
    }
    if (nativeId.value !== input.envelope.session_id) {
      return Trails.Result.err(
        new Trails.ConflictError('Native envelope session does not match scope')
      );
    }
    const nativeKey =
      input.nativeKey ??
      (source === null ? null : sourceNativeKey(source, nativeId.value));
    if (nativeKey === null) {
      return Trails.Result.err(
        new Trails.ValidationError('Native observation scope is required')
      );
    }
    if (
      nativeKey.provider !== input.envelope.source ||
      nativeKey.nativeConversationId.trim() !== nativeId.value
    ) {
      return Trails.Result.err(
        new Trails.ConflictError('Native envelope provenance does not match')
      );
    }
    if (
      source !== null &&
      (nativeKey.stationId !== source.stationId ||
        nativeKey.provider !== source.provider ||
        nativeKey.profileKey.trim() !== source.profileKey)
    ) {
      return Trails.Result.err(
        new Trails.ConflictError('Native envelope source scope does not match')
      );
    }
    const registered = this.identityStore.registerConversation(nativeKey);
    if (registered.isErr()) {
      return registered;
    }
    const metadata = sanitizeHookPayload(
      { ...input.envelope, source: input.envelope.native_source },
      input.envelope.source
    );
    if (metadata === null) {
      return Trails.Result.err(new Trails.ValidationError('Invalid envelope'));
    }
    const event = this.insert(
      {
        capturedAt: validated.value,
        conversationId: registered.value.conversation.id,
        eventName: input.envelope.hook_event_name,
        kind: 'native',
        metadata: {
          ...metadata,
          schema_version: input.envelope.schema_version,
        },
        provider: input.envelope.source,
      },
      provenance
    );
    if (source !== null) {
      this.projections.associateSource(
        registered.value.conversation.id,
        source.id,
        event.sequence
      );
    }
    this.projections.applyNative(event);
    return Trails.Result.ok(event);
  }

  recordGap(
    input: RecordGapInput,
    provenance: EventProvenance | null
  ): Trails.Result<ObservationEvent, IdentityStoreError> {
    const timestamp = validateTimestamp(input.capturedAt);
    if (timestamp.isErr()) {
      return timestamp;
    }
    if (!validGapReasons.has(input.reason)) {
      return Trails.Result.err(
        new Trails.ValidationError('Invalid gap reason')
      );
    }
    if (input.conversationId !== undefined) {
      const conversation = this.identityStore.getConversation(
        input.conversationId
      );
      if (conversation.isErr()) {
        return conversation;
      }
    }
    const sourceId = input.sourceId ?? provenance?.sourceId ?? null;
    if (sourceId !== null && this.sources.byId(sourceId) === null) {
      return Trails.Result.err(
        new Trails.NotFoundError('Observation source not found')
      );
    }
    const event = this.insert(
      {
        capturedAt: timestamp.value,
        conversationId: input.conversationId ?? null,
        eventName: input.reason,
        kind: input.reason === 'disconnect' ? 'disconnect' : 'gap',
        metadata: { reason: input.reason },
        provider: null,
        sourceId,
      },
      provenance
    );
    const conversations =
      input.conversationId === undefined
        ? this.projections.conversationsForSource(sourceId)
        : [input.conversationId];
    this.projections.markGap(conversations, event);
    return Trails.Result.ok(event);
  }

  insert(
    input: {
      capturedAt: string;
      conversationId: string | null;
      eventName: string;
      kind: 'disconnect' | 'gap' | 'native' | 'rex';
      metadata: ObservationMetadata;
      provider: Provider | null;
      sourceId?: number | null;
    },
    provenance: EventProvenance | null
  ): ObservationEvent {
    const sourceId = provenance?.sourceId ?? input.sourceId ?? null;
    this.database.run(
      `INSERT INTO observation_events(
        conversation_id, source_id, source_generation, byte_start, byte_end,
        record_hash, kind, event_name, provider, captured_at, recorded_at,
        metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.conversationId,
        sourceId,
        provenance?.generation ?? null,
        provenance?.byteStart ?? null,
        provenance?.byteEnd ?? null,
        provenance?.recordHash ?? null,
        input.kind,
        input.eventName,
        input.provider,
        input.capturedAt,
        this.clockTimestamp(),
        JSON.stringify(input.metadata),
      ]
    );
    const row = this.database
      .query<EventRow, []>(
        `${EVENT_SELECT} WHERE sequence = last_insert_rowid()`
      )
      .get();
    if (row === null) {
      throw new Error('Observation event insert disappeared');
    }
    return eventFromRow(row);
  }
}
