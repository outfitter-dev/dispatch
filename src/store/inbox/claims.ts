import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../identity/errors.js';
import { transactionResult } from '../identity/transaction.js';
import type { AttemptRepository } from './attempts.js';
import type { MessageRepository } from './messages.js';
import type { AddressedMessage, DeliveryAttempt } from './types.js';
import type { Provider } from '../identity/types.js';

type ClaimInput = Readonly<{
  attemptId: string;
  attemptScope: string;
  bindingGeneration: number;
  matchesMessage: (message: AddressedMessage) => boolean;
  profileKey: string;
  provider: Provider;
  targetActorId: string;
  targetNativeConversationId: string;
}>;

export type DeliveryClaim = Readonly<{
  attemptId: string;
  kind: 'actual_dispatch';
  recordedAt: string;
  scope: string;
}>;

const matchesAttempt = (attempt: DeliveryAttempt, input: ClaimInput): boolean =>
  attempt.status === 'submitting' &&
  attempt.attemptScope === input.attemptScope &&
  attempt.provider === input.provider &&
  attempt.profileKey === input.profileKey &&
  attempt.targetActorId === input.targetActorId &&
  attempt.targetNativeConversationId === input.targetNativeConversationId &&
  attempt.bindingGeneration === input.bindingGeneration;

export class DeliveryClaimRepository {
  private readonly attempts: AttemptRepository;
  private readonly clock: () => string;
  private readonly database: Database;
  private readonly messages: MessageRepository;

  constructor(
    database: Database,
    attempts: AttemptRepository,
    messages: MessageRepository,
    clock: () => string
  ) {
    this.attempts = attempts;
    this.clock = clock;
    this.database = database;
    this.messages = messages;
  }

  claim(input: ClaimInput): Trails.Result<DeliveryClaim, Trails.TrailsError> {
    try {
      return transactionResult(this.database, () => {
        const attempt = this.attempts.get(input.attemptId);
        if (attempt.isErr()) {
          return attempt;
        }
        if (!matchesAttempt(attempt.value, input)) {
          return Trails.Result.err(
            new Trails.ValidationError('Delivery notification is not eligible')
          );
        }
        const message = this.messages.getMessage(attempt.value.messageId);
        if (message.isErr()) {
          return message;
        }
        if (!input.matchesMessage(message.value)) {
          return Trails.Result.err(
            new Trails.ValidationError('Delivery notification is not eligible')
          );
        }
        const recordedAt = this.clock();
        const inserted = this.database.run(
          `INSERT INTO inbox_delivery_claims(
             attempt_id, kind, recorded_at
           ) VALUES (?, 'actual_dispatch', ?)
           ON CONFLICT(attempt_id) DO NOTHING`,
          [attempt.value.id, recordedAt]
        );
        if (inserted.changes !== 1) {
          return Trails.Result.err(
            new Trails.ValidationError(
              'Delivery notification was already claimed'
            )
          );
        }
        return Trails.Result.ok({
          attemptId: attempt.value.id,
          kind: 'actual_dispatch',
          recordedAt,
          scope: attempt.value.attemptScope,
        });
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not claim delivery notification', error)
      );
    }
  }
}
