import type { Database } from 'bun:sqlite';
import { ConflictError, InternalError, Result } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';

import {
  firingSchema,
  notifyRequest,
} from '../events/notification-contract.js';
import { activeThread } from '../events/subscriptions.js';
import { validateClaudeProjectExecutable } from '../providers/claude-project.js';
import type { IdentityStore } from '../store/identity/store.js';
import { transactionResult } from '../store/identity/transaction.js';
import type { InboxStore } from '../store/inbox/store.js';
import type { DeliveryAttempt } from '../store/inbox/types.js';
import {
  CLAUDE_PROJECT_ATTEMPT_SCOPE,
  deliverClaudeProjectMessage,
} from './claude-project.js';
import type { ClaudeProjectSubmit } from './claude-project.js';

interface DeliveryOptions {
  approvedSenderActorIds: ReadonlySet<string>;
  claudePath: string;
  hostId: string;
  identity: IdentityStore;
  inbox: InboxStore;
  notifyThreadIds: ReadonlySet<string>;
  submit?: ClaudeProjectSubmit;
}

interface Pending {
  firing: number;
  request: string;
  payload: string;
  event_key: string;
  source_id: string;
  target_id: string;
  target_session: string;
  target_generation: number;
}

// Select only host-authorized pairs. Ordinary sender exceptions for parents
// and operators do not grant unattended access to a cloud thread.
const next = (db: Database, options: DeliveryOptions) =>
  db
    .query<Pending, [string, string, string]>(
      `SELECT d.firing,s.request,f.payload,f.event_key,s.source_id,s.target_id,s.target_session,s.target_generation
   FROM session_deliveries d
   JOIN session_firings f ON f.sequence=d.firing
   JOIN session_subscriptions s ON s.host_id=f.host_id AND s.id=f.subscription_id
   WHERE d.phase='pending' AND f.host_id=?
     AND s.source_id IN (SELECT value FROM json_each(?))
     AND s.target_id IN (SELECT value FROM json_each(?))
   ORDER BY d.firing LIMIT 1`
    )
    .get(
      options.hostId,
      JSON.stringify([...options.approvedSenderActorIds]),
      JSON.stringify([...options.notifyThreadIds])
    );

const storedJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const sharedAttempt = (
  options: DeliveryOptions,
  job: Pending,
  idempotencyKey: string,
  outcome: { signal: string; result: string }
): Result<DeliveryAttempt | null, TrailsError> => {
  const existing = options.identity
    .databaseConnection()
    .query<
      { id: string; payload: string },
      [string, string, string, string, number, string]
    >(
      `SELECT a.id,f.payload FROM inbox_delivery_attempts a
     JOIN inbox_messages m ON m.id=a.message_id
     LEFT JOIN session_deliveries d ON d.attempt_id=a.id
     LEFT JOIN session_firings f ON f.sequence=d.firing
     WHERE a.attempt_scope=? AND a.idempotency_key=?
       AND m.host_id=? AND m.sender_actor_id=?
       AND m.recipient_binding_generation=? AND m.recipient_native_conversation_id=?
     ORDER BY d.firing LIMIT 1`
    )
    .get(
      CLAUDE_PROJECT_ATTEMPT_SCOPE,
      idempotencyKey,
      options.hostId,
      job.source_id,
      job.target_generation,
      job.target_session
    );
  if (existing === null) {
    return Result.ok(null);
  }
  const prior = firingSchema.safeParse(storedJson(existing.payload));
  const attempt = options.inbox.getAttempt(existing.id);
  if (attempt.isErr()) {
    return attempt;
  }
  if (
    !prior.success ||
    prior.data.correlationId !== job.event_key ||
    prior.data.signal !== outcome.signal ||
    prior.data.result !== outcome.result ||
    attempt.value.targetActorId !== job.target_id
  ) {
    return Result.err(
      new ConflictError('Notification event has a different admitted outcome')
    );
  }
  return attempt;
};

const reserve = (
  job: Pending,
  options: DeliveryOptions
): Result<DeliveryAttempt, TrailsError> => {
  const { identity, hostId, inbox } = options;
  const target = activeThread(identity, hostId, job.target_id);
  if (target.isErr()) {
    return target;
  }
  if (
    target.value.bindingGeneration !== job.target_generation ||
    target.value.nativeSessionId !== job.target_session
  ) {
    return Result.err(new ConflictError('Claude thread enrollment changed'));
  }
  // Revalidate stored fields before submitting to the provider. Only
  // explicit public fields enter the message, never hook metadata or run keys.
  const request = notifyRequest.safeParse(storedJson(job.request));
  const event = firingSchema.safeParse(storedJson(job.payload));
  if (
    !event.success ||
    !request.success ||
    request.data.action !== 'subscribe' ||
    request.data.sourceId !== job.source_id ||
    request.data.targetId !== job.target_id ||
    event.data.correlationId !== job.event_key ||
    !/^[a-f0-9]{64}$/u.test(job.event_key)
  ) {
    return Result.err(new ConflictError('Invalid stored notification'));
  }
  const { signal, result, links, correlationId } = event.data;
  const body = [
    `${request.data.name} — ${signal}`,
    result,
    ...links,
    `Correlation ${correlationId}`,
  ].join('\n');
  // The identity is per event and destination, independent of worker,
  // subscription name or delivery attempt. Overlapping subscriptions converge.
  const idempotencyKey = `notification:${job.target_id}:${correlationId}`;
  // The first admitted body is canonical. A subscription's label and links do
  // not create another send, while a conflicting explicit result stays held.
  const shared = sharedAttempt(options, job, idempotencyKey, {
    result,
    signal,
  });
  if (shared.isErr()) {
    return shared;
  }
  if (shared.value !== null) {
    return Result.ok(shared.value);
  }
  const message = inbox.sendInCurrentTransaction({
    activation: 'request_delivery',
    body,
    expectedRecipientBindingGeneration: job.target_generation,
    hostId,
    idempotencyKey,
    recipientReference: job.target_id,
    senderActorId: job.source_id,
  });
  if (message.isErr()) {
    return message;
  }
  if (
    message.value.recipientBindingGeneration !== job.target_generation ||
    message.value.recipientNativeConversationId !== job.target_session ||
    message.value.recipientActorId !== job.target_id
  ) {
    return Result.err(
      new ConflictError('Notification already addressed to a different binding')
    );
  }
  return inbox.reserveAttempt({
    idempotencyKey,
    messageId: message.value.id,
    scope: CLAUDE_PROJECT_ATTEMPT_SCOPE,
  });
};

const finish = (db: Database, firing: number, phase: 'held' | 'linked') => {
  db.run(
    "UPDATE session_deliveries SET phase=? WHERE firing=? AND phase='pending'",
    [phase, firing]
  );
};

const prepare = (options: DeliveryOptions) => {
  const db = options.identity.databaseConnection();
  return db
    .transaction(() => {
      const job = next(db, options);
      if (job === null) {
        return null;
      }
      // Roll back a refused admission before committing the hold. On a store
      // failure the entire transaction rolls back, including the reservation.
      const reserved = transactionResult(db, () => reserve(job, options));
      if (reserved.isErr()) {
        if (reserved.error instanceof InternalError) {
          throw reserved.error;
        }
        finish(db, job.firing, 'held');
        return null;
      }
      const attempt = reserved.value;
      db.run('UPDATE session_deliveries SET attempt_id=? WHERE firing=?', [
        attempt.id,
        job.firing,
      ]);
      return { attempt, firing: job.firing };
    })
    .immediate();
};

/** At most one new submission per pass. The ledger is authoritative on recovery. */
export const deliverNextNotification = async (
  options: DeliveryOptions
): Promise<void> => {
  // Avoid a write lock on every idle tick. The transaction repeats selection.
  if (next(options.identity.databaseConnection(), options) === null) {
    return;
  }
  if (!options.submit) {
    validateClaudeProjectExecutable(options.claudePath).unwrap();
  }
  const prepared = prepare(options);
  if (prepared === null) {
    return;
  }
  const { attempt, firing } = prepared;
  const db = options.identity.databaseConnection();
  if (attempt.status !== 'reserved') {
    finish(db, firing, 'linked');
    return;
  }
  const delivered = await deliverClaudeProjectMessage({
    claudePath: options.claudePath,
    idempotencyKey: attempt.idempotencyKey,
    identity: options.identity,
    inbox: options.inbox,
    localHostId: options.hostId,
    messageId: attempt.messageId,
    submit: options.submit,
  });
  if (delivered.isErr() && delivered.error instanceof InternalError) {
    throw delivered.error;
  }
  finish(db, firing, delivered.isOk() ? 'linked' : 'held');
};
