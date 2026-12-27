import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../identity/errors.js';
import type { IdentityStore } from '../identity/store.js';
import { AttemptRepository } from './attempts.js';
import { DeliveryClaimRepository } from './claims.js';
import type { DeliveryClaim } from './claims.js';
import { AttemptEvidenceRepository } from './evidence.js';
import { MessageRepository } from './messages.js';
import { migrateInboxDatabase } from './schema.js';
import type {
  AddressedMessage,
  AttemptEvidencePage,
  DeliveryAttempt,
  EvidenceProvenance,
  InboxStoreDependencies,
  MessageActivation,
  MessageFact,
  OperatorProvenance,
  ReconciliationResult,
  SendMessageInput,
  UnknownReason,
} from './types.js';
import { defaultInboxStoreDependencies } from './validation.js';

export type { InboxStoreDependencies } from './types.js';
export type InboxStoreError = Trails.TrailsError;

export class InboxStore {
  private readonly attempts: AttemptRepository;
  private readonly claims: DeliveryClaimRepository;
  private readonly database: Database;
  private readonly evidence: AttemptEvidenceRepository;
  private readonly messages: MessageRepository;

  constructor(
    identityStore: IdentityStore,
    dependencies: InboxStoreDependencies = defaultInboxStoreDependencies
  ) {
    this.database = identityStore.databaseConnection();
    migrateInboxDatabase(this.database);
    this.messages = new MessageRepository(
      this.database,
      identityStore,
      dependencies
    );
    this.attempts = new AttemptRepository(
      this.database,
      identityStore,
      dependencies
    );
    this.claims = new DeliveryClaimRepository(
      this.database,
      this.attempts,
      this.messages,
      dependencies.clock
    );
    this.evidence = new AttemptEvidenceRepository(this.database);
  }

  send(
    input: SendMessageInput
  ): Trails.Result<AddressedMessage, InboxStoreError> {
    return this.messages.send(input);
  }

  sendInCurrentTransaction(
    input: SendMessageInput
  ): Trails.Result<AddressedMessage, InboxStoreError> {
    return this.messages.sendInCurrentTransaction(input);
  }

  getMessage(
    messageId: string
  ): Trails.Result<AddressedMessage, InboxStoreError> {
    return this.messages.getMessage(messageId);
  }

  listInbox(
    recipientActorId: string
  ): Trails.Result<AddressedMessage[], InboxStoreError> {
    return this.messages.listInbox(recipientActorId);
  }

  listFacts(messageId: string): Trails.Result<MessageFact[], InboxStoreError> {
    return this.messages.listFacts(messageId);
  }

  recordRead(input: {
    messageId: string;
    provenance: EvidenceProvenance;
    recipientActorId: string;
  }): Trails.Result<MessageFact, InboxStoreError> {
    return this.messages.recordFact({ ...input, factType: 'read' });
  }

  acknowledge(input: {
    messageId: string;
    provenance: EvidenceProvenance;
    recipientActorId: string;
  }): Trails.Result<MessageFact, InboxStoreError> {
    return this.messages.recordFact({ ...input, factType: 'ack' });
  }

  reply(input: {
    activation?: MessageActivation;
    body: string;
    idempotencyKey: string;
    messageId: string;
    provenance: EvidenceProvenance;
    recipientActorId: string;
  }): Trails.Result<AddressedMessage, InboxStoreError> {
    return this.messages.reply(input);
  }

  reserveAttempt(input: {
    idempotencyKey: string;
    messageId: string;
    scope: string;
  }): Trails.Result<DeliveryAttempt, InboxStoreError> {
    return this.attempts.reserve(input);
  }

  beginSubmission(
    attemptId: string
  ): Trails.Result<DeliveryAttempt, InboxStoreError> {
    return this.attempts.beginSubmission(attemptId);
  }

  recordAcceptedPending(input: {
    attemptId: string;
    nativeMessageId?: string;
    receiptId?: string;
  }): Trails.Result<DeliveryAttempt, InboxStoreError> {
    return this.attempts.accepted(input);
  }

  recordRejected(input: {
    attemptId: string;
    provenance: EvidenceProvenance;
  }): Trails.Result<DeliveryAttempt, InboxStoreError> {
    return this.attempts.rejected(input);
  }

  recordUnknown(input: {
    attemptId: string;
    reason: UnknownReason;
  }): Trails.Result<DeliveryAttempt, InboxStoreError> {
    return this.attempts.unknown(input);
  }

  recordEarlierSubmission(
    attemptId: string
  ): Trails.Result<DeliveryAttempt, InboxStoreError> {
    return this.attempts.earlierSubmission(attemptId);
  }

  getAttempt(
    attemptId: string
  ): Trails.Result<DeliveryAttempt, InboxStoreError> {
    return this.attempts.get(attemptId);
  }

  listAttempts(
    messageId: string
  ): Trails.Result<DeliveryAttempt[], InboxStoreError> {
    return this.attempts.list(messageId);
  }

  listAttemptEvidence(input: {
    afterReconciliationId?: number;
    attemptId: string;
    limit?: number;
  }): Trails.Result<AttemptEvidencePage, InboxStoreError> {
    return this.evidence.list(input);
  }

  claimDeliveryNotification(input: {
    attemptId: string;
    attemptScope: string;
    bindingGeneration: number;
    matchesMessage: (message: AddressedMessage) => boolean;
    profileKey: string;
    provider: DeliveryAttempt['provider'];
    targetActorId: string;
    targetNativeConversationId: string;
  }): Trails.Result<DeliveryClaim, InboxStoreError> {
    return this.claims.claim(input);
  }

  reconcile(input: {
    attemptId: string;
    provenance: EvidenceProvenance;
    result: ReconciliationResult;
  }): Trails.Result<void, InboxStoreError> {
    return this.attempts.reconcile(input);
  }

  allowOperatorRetry(input: {
    attemptId: string;
    provenance: OperatorProvenance;
  }): Trails.Result<void, InboxStoreError> {
    return this.attempts.allowOperatorRetry(input);
  }
}

export const createInboxStore = (
  identityStore: IdentityStore,
  dependencies: InboxStoreDependencies = defaultInboxStoreDependencies
): Trails.Result<InboxStore, Trails.InternalError> => {
  try {
    return Trails.Result.ok(new InboxStore(identityStore, dependencies));
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not prepare inbox database', error)
    );
  }
};
