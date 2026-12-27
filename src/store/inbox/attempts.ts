import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../identity/errors.js';
import type { IdentityStore } from '../identity/store.js';
import { transactionResult } from '../identity/transaction.js';
import { messageHasRecipientConsumption } from './consumption.js';
import type { AttemptRow, MessageRow } from './records.js';
import {
  attemptFromRow,
  attemptSelect,
  messageFromRow,
  messageSelect,
} from './records.js';
import type {
  DeliveryAttempt,
  EvidenceProvenance,
  InboxStoreDependencies,
  OperatorProvenance,
  ReconciliationResult,
  UnknownReason,
} from './types.js';
import {
  isUnknownReason,
  validateBoundedText,
  validateProvenance,
} from './validation.js';

type InboxError = Trails.TrailsError;

interface HoldRow {
  disposition: number | null;
  reconciliation_result: ReconciliationResult | null;
  status: DeliveryAttempt['status'];
}

interface ReconciliationRow {
  result: ReconciliationResult;
}

const optionalEvidence = (
  value: string | undefined,
  label: string
): Trails.Result<string | null, Trails.ValidationError> => {
  if (value === undefined) {
    return Trails.Result.ok(null);
  }
  const validated = validateBoundedText(value, label, 512);
  return validated.isErr() ? validated : Trails.Result.ok(validated.value);
};

export class AttemptRepository {
  private readonly database: Database;
  private readonly dependencies: InboxStoreDependencies;
  private readonly identityStore: IdentityStore;

  constructor(
    database: Database,
    identityStore: IdentityStore,
    dependencies: InboxStoreDependencies
  ) {
    this.database = database;
    this.identityStore = identityStore;
    this.dependencies = dependencies;
  }

  reserve(input: {
    idempotencyKey: string;
    messageId: string;
    scope: string;
  }): Trails.Result<DeliveryAttempt, InboxError> {
    const key = validateBoundedText(
      input.idempotencyKey,
      'idempotency key',
      256
    );
    if (key.isErr()) {
      return key;
    }
    const scope = validateBoundedText(input.scope, 'attempt scope', 256);
    if (scope.isErr()) {
      return scope;
    }
    try {
      return transactionResult(this.database, () => {
        const existing = this.findReservation(scope.value, key.value);
        if (existing !== null) {
          return existing.message_id === input.messageId
            ? Trails.Result.ok(attemptFromRow(existing))
            : Trails.Result.err(
                new Trails.ConflictError(
                  'Attempt idempotency key belongs to another message'
                )
              );
        }
        const messageRow = this.database
          .query<MessageRow, [string]>(`${messageSelect} WHERE id = ?`)
          .get(input.messageId);
        if (messageRow === null) {
          return Trails.Result.err(
            new Trails.NotFoundError('Message not found')
          );
        }
        const message = messageFromRow(messageRow);
        if (
          this.identityStore.isConversationArchived(message.recipientActorId)
        ) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Recipient is archived; unarchive it first'
            )
          );
        }
        if (message.activation !== 'request_delivery') {
          return Trails.Result.err(
            new Trails.ConflictError('Message did not request delivery')
          );
        }
        if (messageHasRecipientConsumption(this.database, message.id)) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Message has recipient consumption evidence'
            )
          );
        }
        const binding = this.identityStore.currentBinding(
          message.recipientActorId
        );
        if (binding.isErr()) {
          return binding;
        }
        if (
          binding.value === null ||
          binding.value.endedAt !== null ||
          binding.value.authority !== 'manage' ||
          binding.value.generation !== message.recipientBindingGeneration ||
          binding.value.nativeConversationId !==
            message.recipientNativeConversationId ||
          binding.value.profileKey !== message.recipientProfileKey ||
          binding.value.provider !== message.recipientProvider
        ) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Message target is missing, stale, or unmanaged'
            )
          );
        }
        if (this.hasRetryHold(input.messageId)) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Message has an unresolved delivery attempt'
            )
          );
        }
        const attempt: DeliveryAttempt = {
          acceptedNativeMessageId: null,
          acceptedReceiptId: null,
          attemptScope: scope.value,
          bindingGeneration: binding.value.generation,
          id: this.dependencies.attemptIdGenerator(),
          idempotencyKey: key.value,
          messageId: message.id,
          profileKey: binding.value.profileKey,
          provider: binding.value.provider,
          reservedAt: this.dependencies.clock(),
          status: 'reserved',
          submissionStartedAt: null,
          targetActorId: binding.value.conversationId,
          targetNativeConversationId: binding.value.nativeConversationId,
          terminalEvidence: null,
          unknownReason: null,
        };
        this.insertAttempt(attempt);
        return Trails.Result.ok(attempt);
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not reserve delivery attempt', error)
      );
    }
  }

  beginSubmission(
    attemptId: string
  ): Trails.Result<DeliveryAttempt, InboxError> {
    try {
      return transactionResult(this.database, () => {
        const attempt = this.get(attemptId);
        if (attempt.isErr()) {
          return attempt;
        }
        if (attempt.value.status !== 'reserved') {
          return Trails.Result.err(
            new Trails.ConflictError('Attempt cannot begin submission')
          );
        }
        if (
          this.identityStore.isConversationArchived(attempt.value.targetActorId)
        ) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Recipient is archived; unarchive it first'
            )
          );
        }
        if (
          messageHasRecipientConsumption(this.database, attempt.value.messageId)
        ) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Message has recipient consumption evidence'
            )
          );
        }
        const binding = this.identityStore.currentBinding(
          attempt.value.targetActorId
        );
        if (binding.isErr()) {
          return binding;
        }
        if (
          binding.value === null ||
          binding.value.endedAt !== null ||
          binding.value.authority !== 'manage' ||
          binding.value.generation !== attempt.value.bindingGeneration ||
          binding.value.provider !== attempt.value.provider ||
          binding.value.profileKey !== attempt.value.profileKey ||
          binding.value.nativeConversationId !==
            attempt.value.targetNativeConversationId
        ) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Attempt target is missing, stale, or unmanaged'
            )
          );
        }
        if (this.hasRetryHold(attempt.value.messageId, attempt.value.id)) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Message has an unresolved delivery attempt'
            )
          );
        }
        const changed = this.database.run(
          `UPDATE inbox_delivery_attempts
           SET status = 'submitting', submission_started_at = ?
           WHERE id = ? AND status = 'reserved'`,
          [this.dependencies.clock(), attemptId]
        );
        return changed.changes === 1
          ? this.get(attemptId)
          : Trails.Result.err(
              new Trails.ConflictError('Attempt cannot begin submission')
            );
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not begin delivery submission', error)
      );
    }
  }

  /**
   * Records that a reserved attempt was submitted before this ledger was
   * restored. It states history, so unlike `beginSubmission` it does not ask
   * whether the target could take a new submission now.
   */
  earlierSubmission(
    attemptId: string
  ): Trails.Result<DeliveryAttempt, InboxError> {
    try {
      return transactionResult(this.database, () => {
        const changed = this.database.run(
          `UPDATE inbox_delivery_attempts
           SET status = 'unknown', submission_started_at = ?,
               unknown_reason = 'process_interrupted'
           WHERE id = ? AND status = 'reserved'`,
          [this.dependencies.clock(), attemptId]
        );
        return changed.changes === 1
          ? this.get(attemptId)
          : Trails.Result.err(
              new Trails.ConflictError('Attempt is not reserved')
            );
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not record the earlier submission', error)
      );
    }
  }

  accepted(input: {
    attemptId: string;
    nativeMessageId?: string;
    receiptId?: string;
  }): Trails.Result<DeliveryAttempt, InboxError> {
    const receipt = optionalEvidence(input.receiptId, 'receipt ID');
    if (receipt.isErr()) {
      return receipt;
    }
    const native = optionalEvidence(input.nativeMessageId, 'native message ID');
    if (native.isErr()) {
      return native;
    }
    if (receipt.value === null && native.value === null) {
      return Trails.Result.err(
        new Trails.ValidationError('Provider acceptance requires an identifier')
      );
    }
    return this.finish(
      input.attemptId,
      `status = 'accepted_pending', accepted_receipt_id = ?,
       accepted_native_message_id = ?`,
      [receipt.value, native.value],
      'record provider acceptance'
    );
  }

  rejected(input: {
    attemptId: string;
    provenance: EvidenceProvenance;
  }): Trails.Result<DeliveryAttempt, InboxError> {
    const provenance = validateProvenance(input.provenance);
    if (provenance.isErr()) {
      return provenance;
    }
    return this.finish(
      input.attemptId,
      `status = 'rejected', terminal_provenance_kind = ?,
       terminal_provenance_reference = ?`,
      [provenance.value.kind, provenance.value.reference],
      'record provider rejection'
    );
  }

  unknown(input: {
    attemptId: string;
    reason: UnknownReason;
  }): Trails.Result<DeliveryAttempt, InboxError> {
    if (!isUnknownReason(input.reason)) {
      return Trails.Result.err(
        new Trails.ValidationError('Invalid unknown reason')
      );
    }
    return this.finish(
      input.attemptId,
      `status = 'unknown', unknown_reason = ?`,
      [input.reason],
      'record unknown submission outcome'
    );
  }

  get(attemptId: string): Trails.Result<DeliveryAttempt, InboxError> {
    try {
      const row = this.database
        .query<AttemptRow, [string]>(`${attemptSelect} WHERE id = ?`)
        .get(attemptId);
      return row === null
        ? Trails.Result.err(new Trails.NotFoundError('Attempt not found'))
        : Trails.Result.ok(attemptFromRow(row));
    } catch (error) {
      return Trails.Result.err(internalError('Could not get attempt', error));
    }
  }

  list(messageId: string): Trails.Result<DeliveryAttempt[], InboxError> {
    try {
      const rows = this.database
        .query<AttemptRow, [string]>(
          `${attemptSelect} WHERE message_id = ? ORDER BY reserved_at, id`
        )
        .all(messageId);
      return Trails.Result.ok(rows.map(attemptFromRow));
    } catch (error) {
      return Trails.Result.err(internalError('Could not list attempts', error));
    }
  }

  reconcile(input: {
    attemptId: string;
    provenance: EvidenceProvenance;
    result: ReconciliationResult;
  }): Trails.Result<void, InboxError> {
    const provenance = validateProvenance(input.provenance);
    if (provenance.isErr()) {
      return provenance;
    }
    try {
      return transactionResult(this.database, () => {
        const attempt = this.get(input.attemptId);
        if (attempt.isErr()) {
          return attempt;
        }
        if (
          attempt.value.status === 'reserved' ||
          attempt.value.status === 'rejected'
        ) {
          return Trails.Result.err(
            new Trails.ConflictError('Attempt does not require reconciliation')
          );
        }
        const latest = this.latestReconciliation(input.attemptId);
        if (latest !== null && latest.result !== 'unknown') {
          return latest.result === input.result
            ? Trails.Result.ok()
            : Trails.Result.err(
                new Trails.ConflictError(
                  'Attempt has contradictory definitive reconciliation'
                )
              );
        }
        this.database.run(
          `INSERT INTO inbox_attempt_reconciliations(
            attempt_id, result, provenance_kind, provenance_reference, recorded_at
          ) VALUES (?, ?, ?, ?, ?)`,
          [
            input.attemptId,
            input.result,
            provenance.value.kind,
            provenance.value.reference,
            this.dependencies.clock(),
          ]
        );
        return Trails.Result.ok();
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not reconcile attempt', error)
      );
    }
  }

  allowOperatorRetry(input: {
    attemptId: string;
    provenance: OperatorProvenance;
  }): Trails.Result<void, InboxError> {
    const provenance = validateProvenance(input.provenance);
    if (provenance.isErr()) {
      return provenance;
    }
    if (input.provenance.kind !== 'operator') {
      return Trails.Result.err(
        new Trails.ValidationError('Retry disposition requires an operator')
      );
    }
    try {
      return transactionResult(this.database, () => {
        const attempt = this.get(input.attemptId);
        if (attempt.isErr()) {
          return attempt;
        }
        if (
          attempt.value.status !== 'submitting' &&
          attempt.value.status !== 'accepted_pending' &&
          attempt.value.status !== 'unknown'
        ) {
          return Trails.Result.err(
            new Trails.ConflictError('Attempt does not hold retry')
          );
        }
        if (
          messageHasRecipientConsumption(this.database, attempt.value.messageId)
        ) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Message has recipient consumption evidence'
            )
          );
        }
        if (this.latestReconciliation(input.attemptId)?.result === 'consumed') {
          return Trails.Result.err(
            new Trails.ConflictError('Consumed attempt cannot be retried')
          );
        }
        this.database.run(
          `INSERT INTO inbox_retry_dispositions(
            attempt_id, provenance_kind, provenance_reference, recorded_at
          ) VALUES (?, 'operator', ?, ?)`,
          [
            input.attemptId,
            provenance.value.reference,
            this.dependencies.clock(),
          ]
        );
        return Trails.Result.ok();
      });
    } catch (error) {
      return Trails.Result.err(
        error instanceof Error && error.message.includes('UNIQUE constraint')
          ? new Trails.ConflictError('Retry disposition already exists')
          : internalError('Could not record retry disposition', error)
      );
    }
  }

  private finish(
    attemptId: string,
    assignment: string,
    values: (string | null)[],
    operation: string
  ): Trails.Result<DeliveryAttempt, InboxError> {
    try {
      const changed = this.database.run(
        `UPDATE inbox_delivery_attempts SET ${assignment}
         WHERE id = ? AND status = 'submitting'`,
        [...values, attemptId]
      );
      return changed.changes === 1
        ? this.get(attemptId)
        : Trails.Result.err(
            new Trails.ConflictError('Attempt is not submitting')
          );
    } catch (error) {
      return Trails.Result.err(internalError(`Could not ${operation}`, error));
    }
  }

  private hasRetryHold(
    messageId: string,
    excludedAttemptId: string | null = null
  ): boolean {
    const rows = this.database
      .query<HoldRow, [string, string | null, string | null]>(
        `SELECT a.status, r.result AS reconciliation_result,
           d.attempt_id AS disposition
         FROM inbox_delivery_attempts a
         LEFT JOIN inbox_attempt_reconciliations r ON r.id = (
           SELECT latest.id FROM inbox_attempt_reconciliations latest
           WHERE latest.attempt_id = a.id ORDER BY latest.id DESC LIMIT 1
         )
         LEFT JOIN inbox_retry_dispositions d ON d.attempt_id = a.id
         WHERE a.message_id = ?
           AND (? IS NULL OR a.id <> ?)
           AND a.status IN ('reserved', 'submitting', 'accepted_pending', 'unknown')`
      )
      .all(messageId, excludedAttemptId, excludedAttemptId);
    return rows.some(
      (row) =>
        row.status === 'reserved' ||
        row.reconciliation_result === 'consumed' ||
        (row.reconciliation_result !== 'not_consumed' &&
          row.disposition === null)
    );
  }

  private latestReconciliation(attemptId: string): ReconciliationRow | null {
    return this.database
      .query<ReconciliationRow, [string]>(
        `SELECT result FROM inbox_attempt_reconciliations
         WHERE attempt_id = ? ORDER BY id DESC LIMIT 1`
      )
      .get(attemptId);
  }

  private findReservation(scope: string, key: string): AttemptRow | null {
    return this.database
      .query<AttemptRow, [string, string]>(
        `${attemptSelect} WHERE attempt_scope = ? AND idempotency_key = ?`
      )
      .get(scope, key);
  }

  private insertAttempt(attempt: DeliveryAttempt): void {
    this.database.run(
      `INSERT INTO inbox_delivery_attempts(
        id, message_id, attempt_scope, idempotency_key, target_actor_id,
        provider, profile_key, target_native_conversation_id,
        binding_generation, status, reserved_at, submission_started_at,
        accepted_receipt_id, accepted_native_message_id,
        terminal_provenance_kind, terminal_provenance_reference, unknown_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        attempt.id,
        attempt.messageId,
        attempt.attemptScope,
        attempt.idempotencyKey,
        attempt.targetActorId,
        attempt.provider,
        attempt.profileKey,
        attempt.targetNativeConversationId,
        attempt.bindingGeneration,
        attempt.status,
        attempt.reservedAt,
        attempt.submissionStartedAt,
        attempt.acceptedReceiptId,
        attempt.acceptedNativeMessageId,
        null,
        null,
        attempt.unknownReason,
      ]
    );
  }
}
