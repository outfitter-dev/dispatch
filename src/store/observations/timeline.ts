import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from '../identity/errors.js';
import { internalError } from '../identity/errors.js';
import type { IdentityStore } from '../identity/store.js';
import { EVENT_SELECT } from './journal.js';
import { eventFromRow } from './records.js';
import type { EventRow } from './records.js';
import type { TimelinePage } from './types.js';
import { validateNonNegativeInteger } from './validation.js';

export class ObservationTimelineRepository {
  private readonly database: Database;
  private readonly identityStore: IdentityStore;

  constructor(database: Database, identityStore: IdentityStore) {
    this.database = database;
    this.identityStore = identityStore;
  }

  list(input: {
    afterSequence?: number;
    conversationId: string;
    limit?: number;
    throughSequence?: number;
  }): Trails.Result<TimelinePage, IdentityStoreError> {
    const after = input.afterSequence ?? 0;
    const limit = input.limit ?? 100;
    const validAfter = validateNonNegativeInteger(after, 'timeline cursor');
    if (validAfter.isErr()) {
      return validAfter;
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return Trails.Result.err(
        new Trails.ValidationError('Timeline limit must be between 1 and 200')
      );
    }
    try {
      if (this.identityStore.getConversation(input.conversationId).isErr()) {
        return Trails.Result.err(
          new Trails.NotFoundError('Conversation not found')
        );
      }
      const eligible = `(
        conversation_id = ? OR (
          conversation_id IS NULL AND EXISTS (
            SELECT 1 FROM observation_projection_sources AS projection_source
            WHERE projection_source.conversation_id = ?
              AND projection_source.source_id = observation_events.source_id
              AND observation_events.sequence >= projection_source.first_sequence
          )
        )
      )`;
      const maximum =
        this.database
          .query<{ maximum: number | null }, [string, string]>(
            `SELECT max(sequence) AS maximum FROM observation_events WHERE ${eligible}`
          )
          .get(input.conversationId, input.conversationId)?.maximum ?? 0;
      const through = input.throughSequence ?? maximum;
      const validThrough = validateNonNegativeInteger(
        through,
        'timeline snapshot sequence'
      );
      if (validThrough.isErr()) {
        return validThrough;
      }
      if (through > maximum) {
        return Trails.Result.err(
          new Trails.ValidationError(
            'Timeline snapshot exceeds latest sequence'
          )
        );
      }
      if (after > through) {
        return Trails.Result.err(
          new Trails.ValidationError('Timeline cursor exceeds snapshot')
        );
      }
      const rows = this.database
        .query<EventRow, [string, string, number, number, number]>(
          `${EVENT_SELECT}
           WHERE ${eligible} AND sequence > ? AND sequence <= ?
           ORDER BY sequence LIMIT ?`
        )
        .all(
          input.conversationId,
          input.conversationId,
          after,
          through,
          limit + 1
        );
      const hasMore = rows.length > limit;
      if (hasMore) {
        rows.pop();
      }
      const events = rows.map(eventFromRow);
      return Trails.Result.ok({
        events,
        nextAfterSequence:
          hasMore && events.length > 0
            ? (events.at(-1)?.sequence ?? null)
            : null,
        throughSequence: through,
      });
    } catch (error) {
      return Trails.Result.err(internalError('Could not list timeline', error));
    }
  }

  listLatest(input: {
    conversationId: string;
    limit?: number;
  }): Trails.Result<TimelinePage, IdentityStoreError> {
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return Trails.Result.err(
        new Trails.ValidationError('Timeline limit must be between 1 and 200')
      );
    }
    try {
      if (this.identityStore.getConversation(input.conversationId).isErr()) {
        return Trails.Result.err(
          new Trails.NotFoundError('Conversation not found')
        );
      }
      const eligible = `(
        conversation_id = ? OR (
          conversation_id IS NULL AND EXISTS (
            SELECT 1 FROM observation_projection_sources AS projection_source
            WHERE projection_source.conversation_id = ?
              AND projection_source.source_id = observation_events.source_id
              AND observation_events.sequence >= projection_source.first_sequence
          )
        )
      )`;
      const rows = this.database
        .query<EventRow, [string, string, number]>(
          `${EVENT_SELECT}
           WHERE ${eligible}
           ORDER BY sequence DESC LIMIT ?`
        )
        .all(input.conversationId, input.conversationId, limit);
      rows.reverse();
      const events = rows.map(eventFromRow);
      const throughSequence = events.at(-1)?.sequence ?? 0;
      return Trails.Result.ok({
        events,
        nextAfterSequence: null,
        throughSequence,
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not list latest timeline events', error)
      );
    }
  }
}
