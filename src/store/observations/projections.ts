import type { Database } from 'bun:sqlite';

import { projectionFromRow } from './records.js';
import type { ProjectionRow } from './records.js';
import type { ObservationEvent, ObservationProjection } from './types.js';

const projectionSelect = `SELECT
  conversation_id, activity, activity_at, activity_sequence, presence,
  presence_at, presence_sequence, attention, attention_at,
  attention_sequence, attention_notification_type, last_observed_at,
  last_sequence, health, degraded_at, last_gap_sequence
  FROM observation_projections`;

const workingEvents = new Set([
  'PostToolUse',
  'PostToolUseFailure',
  'PreToolUse',
  'UserPromptSubmit',
]);

const projectedActivity = (
  eventName: string
): 'boundary' | 'interrupted' | 'working' | undefined => {
  if (workingEvents.has(eventName)) {
    return 'working';
  }
  if (eventName === 'Interrupt') {
    return 'interrupted';
  }
  if (eventName === 'Stop' || eventName === 'StopFailure') {
    return 'boundary';
  }
  return undefined;
};

const projectedPresence = (
  eventName: string
): 'absent' | 'present' | undefined => {
  if (eventName === 'SessionStart') {
    return 'present';
  }
  if (eventName === 'SessionEnd') {
    return 'absent';
  }
  return undefined;
};

export class ObservationProjectionRepository {
  private readonly clock: () => string;
  private readonly database: Database;
  private readonly staleAfterMs: number;

  constructor(database: Database, clock: () => string, staleAfterMs: number) {
    this.clock = clock;
    this.database = database;
    this.staleAfterMs = staleAfterMs;
  }

  get(conversationId: string): ObservationProjection | null {
    const row = this.database
      .query<ProjectionRow, [string]>(
        `${projectionSelect} WHERE conversation_id = ?`
      )
      .get(conversationId);
    return row === null ? null : this.materialize(row);
  }

  list(): ObservationProjection[] {
    return this.database
      .query<ProjectionRow, []>(`${projectionSelect} ORDER BY conversation_id`)
      .all()
      .map((row) => this.materialize(row));
  }

  associateSource(
    conversationId: string,
    sourceId: number,
    firstSequence: number
  ): void {
    this.database.run(
      `INSERT INTO observation_projection_sources(
        conversation_id, source_id, first_sequence
      ) VALUES (?, ?, ?)
      ON CONFLICT(conversation_id, source_id) DO NOTHING`,
      [conversationId, sourceId, firstSequence]
    );
  }

  conversationsForSource(sourceId: number | null): string[] {
    if (sourceId === null) {
      return [];
    }
    return this.database
      .query<{ conversation_id: string }, [number]>(
        `SELECT conversation_id FROM observation_projection_sources
         WHERE source_id = ? ORDER BY conversation_id`
      )
      .all(sourceId)
      .map((row) => row.conversation_id);
  }

  applyNative(event: ObservationEvent): void {
    if (event.conversationId === null) {
      return;
    }
    const notification =
      typeof event.metadata.notification_type === 'string'
        ? event.metadata.notification_type
        : null;
    this.update(event.conversationId, event, {
      activity: projectedActivity(event.eventName),
      attention: event.eventName === 'Notification' ? 'observed' : undefined,
      notificationType:
        event.eventName === 'Notification'
          ? (notification ?? 'unknown')
          : undefined,
      presence: projectedPresence(event.eventName),
    });
  }

  markGap(conversationIds: string[], event: ObservationEvent): void {
    for (const conversationId of conversationIds) {
      this.ensure(conversationId, event.sequence);
      this.database.run(
        `UPDATE observation_projections
         SET health = 'degraded', degraded_at = ?, last_gap_sequence = ?,
             last_sequence = max(last_sequence, ?)
         WHERE conversation_id = ?
           AND (degraded_at IS NULL OR degraded_at <= ?)
           AND (last_observed_at IS NULL OR last_observed_at <= ?)`,
        [
          event.capturedAt,
          event.sequence,
          event.sequence,
          conversationId,
          event.capturedAt,
          event.capturedAt,
        ]
      );
    }
  }

  ensure(conversationId: string, sequence: number): void {
    this.database.run(
      `INSERT INTO observation_projections(
        conversation_id, activity, activity_at, activity_sequence, presence,
        presence_at, presence_sequence, attention, attention_at,
        attention_sequence, attention_notification_type, last_observed_at,
        last_sequence, health, degraded_at, last_gap_sequence
      ) VALUES (?, 'unknown', NULL, NULL, 'unknown', NULL, NULL, 'unknown',
                NULL, NULL, NULL, NULL, ?, 'healthy', NULL, NULL)
      ON CONFLICT(conversation_id) DO NOTHING`,
      [conversationId, sequence]
    );
  }

  advanceSequence(conversationId: string, sequence: number): void {
    this.ensure(conversationId, sequence);
    this.database.run(
      `UPDATE observation_projections
       SET last_sequence = max(last_sequence, ?)
       WHERE conversation_id = ?`,
      [sequence, conversationId]
    );
  }

  private update(
    conversationId: string,
    event: ObservationEvent,
    changes: {
      activity?: 'boundary' | 'interrupted' | 'working';
      attention?: 'observed';
      notificationType?: string;
      presence?: 'absent' | 'present';
    }
  ): void {
    this.ensure(conversationId, event.sequence);
    if (changes.activity !== undefined) {
      this.database.run(
        `UPDATE observation_projections
         SET activity = ?, activity_at = ?, activity_sequence = ?
         WHERE conversation_id = ? AND (activity_at IS NULL OR activity_at <= ?)`,
        [
          changes.activity,
          event.capturedAt,
          event.sequence,
          conversationId,
          event.capturedAt,
        ]
      );
    }
    if (changes.presence !== undefined) {
      this.database.run(
        `UPDATE observation_projections
         SET presence = ?, presence_at = ?, presence_sequence = ?
         WHERE conversation_id = ? AND (presence_at IS NULL OR presence_at <= ?)`,
        [
          changes.presence,
          event.capturedAt,
          event.sequence,
          conversationId,
          event.capturedAt,
        ]
      );
    }
    if (changes.attention !== undefined) {
      this.database.run(
        `UPDATE observation_projections
         SET attention = ?, attention_at = ?, attention_sequence = ?,
             attention_notification_type = ?
         WHERE conversation_id = ? AND (attention_at IS NULL OR attention_at <= ?)`,
        [
          changes.attention,
          event.capturedAt,
          event.sequence,
          changes.notificationType ?? 'unknown',
          conversationId,
          event.capturedAt,
        ]
      );
    }
    this.database.run(
      `UPDATE observation_projections
       SET last_observed_at = CASE
             WHEN last_observed_at IS NULL OR last_observed_at <= ? THEN ?
             ELSE last_observed_at
           END,
           last_sequence = max(last_sequence, ?),
           health = CASE
             WHEN degraded_at IS NULL OR degraded_at <= ? OR (
               ? IS NOT NULL AND EXISTS (
                 SELECT 1 FROM observation_events AS gap_event
                 WHERE gap_event.sequence = observation_projections.last_gap_sequence
                   AND gap_event.source_id = ?
                   AND gap_event.sequence < ?
               )
             ) THEN 'healthy'
             ELSE health
           END,
           degraded_at = CASE
             WHEN degraded_at IS NULL OR degraded_at <= ? OR (
               ? IS NOT NULL AND EXISTS (
                 SELECT 1 FROM observation_events AS gap_event
                 WHERE gap_event.sequence = observation_projections.last_gap_sequence
                   AND gap_event.source_id = ?
                   AND gap_event.sequence < ?
               )
             ) THEN NULL
             ELSE degraded_at
           END
       WHERE conversation_id = ?`,
      [
        event.capturedAt,
        event.capturedAt,
        event.sequence,
        event.capturedAt,
        event.sourceId,
        event.sourceId,
        event.sequence,
        event.capturedAt,
        event.sourceId,
        event.sourceId,
        event.sequence,
        conversationId,
      ]
    );
  }

  private materialize(row: ProjectionRow): ObservationProjection {
    return projectionFromRow(row, Date.parse(this.clock()), this.staleAfterMs);
  }
}
