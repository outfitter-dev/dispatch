import * as Trails from '@ontrails/core';

import type { Page } from './reads.js';
import { readAttemptPage, readFactPage, readInboxPage } from './reads.js';
import type { ActorPrincipal } from '../services/actor.js';
import type { InboxServices } from '../services/inbox.js';
import type {
  AddressedMessage,
  DeliveryAttempt,
  MessageActivation,
  MessageFact,
  ReconciliationResult,
} from '../store/inbox/index.js';
import type { Provider } from '../store/identity/types.js';

type MessagingError = Trails.TrailsError;

const accessibleMessage = (
  services: InboxServices,
  actorId: string,
  messageId: string,
  recipientOnly: boolean
): Trails.Result<AddressedMessage, MessagingError> => {
  const message = services.inboxStore.getMessage(messageId);
  if (message.isErr()) {
    return message;
  }
  const allowed = recipientOnly
    ? message.value.recipientActorId === actorId
    : message.value.recipientActorId === actorId ||
      message.value.senderActorId === actorId;
  return allowed
    ? message
    : Trails.Result.err(
        new Trails.PermissionError('Message does not belong to actor')
      );
};

export const sendMessage = (
  services: InboxServices,
  actor: ActorPrincipal,
  input: Readonly<{
    activation?: MessageActivation;
    body: string;
    idempotencyKey: string;
    recipientProvider?: Provider;
    recipientReference: string;
  }>
) =>
  services.inboxStore.send({
    activation: input.activation,
    body: input.body,
    idempotencyKey: input.idempotencyKey,
    recipientProvider: input.recipientProvider,
    recipientReference: input.recipientReference,
    senderActorId: actor.actorId,
    stationId: actor.conversation.stationId,
  });

export const listInbox = (
  services: InboxServices,
  actor: ActorPrincipal,
  input: Readonly<{ after?: string; limit: number }>
): Trails.Result<Page<AddressedMessage>, MessagingError> =>
  readInboxPage(services, { actorId: actor.actorId, ...input });

export const showMessage = (
  services: InboxServices,
  actor: ActorPrincipal,
  input: Readonly<{
    afterFactId?: number;
    factLimit: number;
    messageId: string;
  }>
) => {
  const message = accessibleMessage(
    services,
    actor.actorId,
    input.messageId,
    false
  );
  if (message.isErr()) {
    return message;
  }
  const facts = readFactPage(services, {
    afterFactId: input.afterFactId,
    limit: input.factLimit,
    messageId: input.messageId,
  });
  if (facts.isErr()) {
    return facts;
  }
  return Trails.Result.ok({
    facts: facts.value.facts,
    message: message.value,
    nextAfterFactId: facts.value.nextAfterFactId,
  });
};

const recordRecipientFact = (
  services: InboxServices,
  actor: ActorPrincipal,
  messageId: string,
  factType: 'ack' | 'read'
): Trails.Result<MessageFact, MessagingError> => {
  const message = accessibleMessage(services, actor.actorId, messageId, true);
  if (message.isErr()) {
    return message;
  }
  const input = {
    messageId,
    provenance: actor.provenance,
    recipientActorId: actor.actorId,
  };
  return factType === 'read'
    ? services.inboxStore.recordRead(input)
    : services.inboxStore.acknowledge(input);
};

export const readMessage = (
  services: InboxServices,
  actor: ActorPrincipal,
  messageId: string
) => recordRecipientFact(services, actor, messageId, 'read');

export const acknowledgeMessage = (
  services: InboxServices,
  actor: ActorPrincipal,
  messageId: string
) => recordRecipientFact(services, actor, messageId, 'ack');

export const replyMessage = (
  services: InboxServices,
  actor: ActorPrincipal,
  input: Readonly<{
    activation?: MessageActivation;
    body: string;
    idempotencyKey: string;
    messageId: string;
  }>
) => {
  const message = accessibleMessage(
    services,
    actor.actorId,
    input.messageId,
    true
  );
  return message.isErr()
    ? message
    : services.inboxStore.reply({
        activation: input.activation,
        body: input.body,
        idempotencyKey: input.idempotencyKey,
        messageId: input.messageId,
        provenance: actor.provenance,
        recipientActorId: actor.actorId,
      });
};

const ownedAttempt = (
  services: InboxServices,
  actor: ActorPrincipal,
  attemptId: string
): Trails.Result<DeliveryAttempt, MessagingError> => {
  const attempt = services.inboxStore.getAttempt(attemptId);
  if (attempt.isErr()) {
    return attempt;
  }
  const message = accessibleMessage(
    services,
    actor.actorId,
    attempt.value.messageId,
    false
  );
  return message.isErr() ? message : attempt;
};

export const listMessageAttempts = (
  services: InboxServices,
  actor: ActorPrincipal,
  input: Readonly<{ after?: string; limit: number; messageId: string }>
): Trails.Result<Page<DeliveryAttempt>, MessagingError> => {
  const message = accessibleMessage(
    services,
    actor.actorId,
    input.messageId,
    false
  );
  if (message.isErr()) {
    return message;
  }
  return readAttemptPage(services, input);
};

export const showAttempt = (
  services: InboxServices,
  actor: ActorPrincipal,
  input: Readonly<{
    afterReconciliationId?: number;
    attemptId: string;
    evidenceLimit: number;
  }>
) => {
  const attempt = ownedAttempt(services, actor, input.attemptId);
  if (attempt.isErr()) {
    return attempt;
  }
  const evidence = services.inboxStore.listAttemptEvidence({
    afterReconciliationId: input.afterReconciliationId,
    attemptId: input.attemptId,
    limit: input.evidenceLimit,
  });
  return evidence.isErr()
    ? evidence
    : Trails.Result.ok({ attempt: attempt.value, evidence: evidence.value });
};

export const reconcileAttempt = (
  services: InboxServices,
  actor: ActorPrincipal,
  input: Readonly<{ attemptId: string; result: ReconciliationResult }>
) => {
  const attempt = ownedAttempt(services, actor, input.attemptId);
  if (attempt.isErr()) {
    return attempt;
  }
  return services.inboxStore.reconcile({
    attemptId: input.attemptId,
    provenance: actor.provenance,
    result: input.result,
  });
};

export const allowAttemptRetry = (
  services: InboxServices,
  actor: ActorPrincipal,
  attemptId: string
) => {
  const attempt = ownedAttempt(services, actor, attemptId);
  if (attempt.isErr()) {
    return attempt;
  }
  if (actor.provenance.kind !== 'operator') {
    return Trails.Result.err(
      new Trails.PermissionError('Retry disposition requires an operator')
    );
  }
  return services.inboxStore.allowOperatorRetry({
    attemptId,
    provenance: {
      kind: 'operator',
      reference: actor.provenance.reference,
    },
  });
};
