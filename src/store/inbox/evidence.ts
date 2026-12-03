import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../identity/errors.js';
import type {
  AttemptEvidencePage,
  EvidenceProvenance,
  ReconciliationResult,
} from './types.js';

type InboxError = Trails.TrailsError;

interface ReconciliationEvidenceRow {
  id: number;
  provenance_kind: EvidenceProvenance['kind'];
  provenance_reference: string;
  recorded_at: string;
  result: ReconciliationResult;
}

interface RetryDispositionRow {
  provenance_reference: string;
  recorded_at: string;
}

interface ReconciliationCursorRow {
  attempt_id: string;
}

interface DeliveryNotificationRow {
  attempt_scope: string;
  kind: 'actual_dispatch' | 'legacy_unresolved';
  recorded_at: string;
}

export class AttemptEvidenceRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  list(input: {
    afterReconciliationId?: number;
    attemptId: string;
    limit?: number;
  }): Trails.Result<AttemptEvidencePage, InboxError> {
    const after = input.afterReconciliationId ?? 0;
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(after) || after < 0) {
      return Trails.Result.err(
        new Trails.ValidationError('Invalid reconciliation cursor')
      );
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'Attempt evidence limit must be between 1 and 200'
        )
      );
    }
    try {
      const present = this.database
        .query<{ present: number }, [string]>(
          'SELECT 1 AS present FROM inbox_delivery_attempts WHERE id = ?'
        )
        .get(input.attemptId);
      if (present === null) {
        return Trails.Result.err(new Trails.NotFoundError('Attempt not found'));
      }
      if (after > 0) {
        const cursor = this.database
          .query<ReconciliationCursorRow, [number]>(
            'SELECT attempt_id FROM inbox_attempt_reconciliations WHERE id = ?'
          )
          .get(after);
        if (cursor === null || cursor.attempt_id !== input.attemptId) {
          return Trails.Result.err(
            new Trails.ValidationError(
              'Reconciliation cursor does not belong to attempt'
            )
          );
        }
      }
      const rows = this.database
        .query<ReconciliationEvidenceRow, [string, number, number]>(
          `SELECT id, result, provenance_kind, provenance_reference, recorded_at
           FROM inbox_attempt_reconciliations
           WHERE attempt_id = ? AND id > ? ORDER BY id LIMIT ?`
        )
        .all(input.attemptId, after, limit + 1);
      const hasMore = rows.length > limit;
      if (hasMore) {
        rows.pop();
      }
      const disposition = this.database
        .query<RetryDispositionRow, [string]>(
          `SELECT provenance_reference, recorded_at
           FROM inbox_retry_dispositions WHERE attempt_id = ?`
        )
        .get(input.attemptId);
      const notification = this.database
        .query<DeliveryNotificationRow, [string]>(
          `SELECT attempts.attempt_scope, claims.kind, claims.recorded_at
           FROM inbox_delivery_claims AS claims
           JOIN inbox_delivery_attempts AS attempts
             ON attempts.id = claims.attempt_id
           WHERE claims.attempt_id = ?`
        )
        .get(input.attemptId);
      const reconciliations = rows.map((row) => ({
        id: row.id,
        provenance: {
          kind: row.provenance_kind,
          reference: row.provenance_reference,
        },
        recordedAt: row.recorded_at,
        result: row.result,
      }));
      return Trails.Result.ok({
        attemptId: input.attemptId,
        deliveryNotification:
          notification === null
            ? null
            : {
                kind: notification.kind,
                recordedAt: notification.recorded_at,
                scope: notification.attempt_scope,
              },
        nextAfterReconciliationId:
          hasMore && reconciliations.length > 0
            ? (reconciliations.at(-1)?.id ?? null)
            : null,
        reconciliations,
        retryDisposition:
          disposition === null
            ? null
            : {
                provenance: {
                  kind: 'operator',
                  reference: disposition.provenance_reference,
                },
                recordedAt: disposition.recorded_at,
              },
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not list attempt evidence', error)
      );
    }
  }
}
