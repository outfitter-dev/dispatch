import type { Database } from 'bun:sqlite';

import type { ObservationEvent } from './types.js';

const sourceScope = (sourceId: number): string => `source:${sourceId}`;
const globalScope = (sequence: number): string => `global:${sequence}`;

export class ObservationProjectionGapRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  mark(conversationId: string, event: ObservationEvent): void {
    if (event.sourceId === null) {
      const projection = this.database
        .query<{ last_observed_at: string | null }, [string]>(
          `SELECT last_observed_at FROM observation_projections
           WHERE conversation_id = ?`
        )
        .get(conversationId);
      if (
        projection?.last_observed_at !== null &&
        projection?.last_observed_at !== undefined &&
        projection.last_observed_at > event.capturedAt
      ) {
        this.refreshProjection(conversationId, event.sequence);
        return;
      }
    }
    const scope =
      event.sourceId === null
        ? globalScope(event.sequence)
        : sourceScope(event.sourceId);
    this.database.run(
      `INSERT INTO observation_projection_gaps(
        conversation_id, scope, source_id, gap_sequence, captured_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, scope) DO UPDATE SET
        gap_sequence = excluded.gap_sequence,
        captured_at = excluded.captured_at
      WHERE excluded.gap_sequence > observation_projection_gaps.gap_sequence`,
      [conversationId, scope, event.sourceId, event.sequence, event.capturedAt]
    );
    this.refreshProjection(conversationId, event.sequence);
  }

  resolve(conversationId: string, event: ObservationEvent): void {
    if (event.sourceId !== null) {
      this.database.run(
        `DELETE FROM observation_projection_gaps
         WHERE conversation_id = ? AND scope = ? AND gap_sequence < ?`,
        [conversationId, sourceScope(event.sourceId), event.sequence]
      );
    }
    this.database.run(
      `DELETE FROM observation_projection_gaps
       WHERE conversation_id = ? AND source_id IS NULL
         AND gap_sequence < ? AND captured_at <= ?`,
      [conversationId, event.sequence, event.capturedAt]
    );
    this.refreshProjection(conversationId, event.sequence);
  }

  private refreshProjection(conversationId: string, sequence: number): void {
    this.database.run(
      `UPDATE observation_projections
       SET health = CASE
             WHEN EXISTS (
               SELECT 1 FROM observation_projection_gaps
               WHERE conversation_id = ?
             ) THEN 'degraded'
             ELSE 'healthy'
           END,
           degraded_at = (
             SELECT captured_at FROM observation_projection_gaps
             WHERE conversation_id = ?
             ORDER BY gap_sequence DESC LIMIT 1
           ),
           last_gap_sequence = (
             SELECT max(gap_sequence) FROM observation_projection_gaps
             WHERE conversation_id = ?
           ),
           last_sequence = max(last_sequence, ?)
       WHERE conversation_id = ?`,
      [conversationId, conversationId, conversationId, sequence, conversationId]
    );
  }
}
