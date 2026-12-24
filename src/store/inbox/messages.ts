import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../identity/errors.js';
import type { IdentityStore } from '../identity/store.js';
import type { NativeKey, RuntimeBinding } from '../identity/types.js';
import { transactionResult } from '../identity/transaction.js';
import type { FactRow, MessageAdmissionRow, MessageRow } from './records.js';
import { factFromRow, messageFromRow, messageSelect } from './records.js';
import type {
  AddressedMessage,
  EvidenceProvenance,
  InboxStoreDependencies,
  MessageFact,
  SendMessageInput,
} from './types.js';
import {
  admissionScope,
  payloadDigest,
  validateBody,
  validateBoundedText,
  validateProvenance,
} from './validation.js';

type InboxError = Trails.TrailsError;

type InternalSendMessageInput = SendMessageInput &
  Readonly<{ replyTo?: string }>;

interface NativeKeyRow {
  native_conversation_id: string;
  profile_key: string;
  provider: 'claude' | 'codex';
  host_id: string;
}

const verifyExpectedBindingGeneration = (
  binding: ReturnType<IdentityStore['currentBinding']>,
  expectedGeneration: number | null | undefined
): ReturnType<IdentityStore['currentBinding']> => {
  if (binding.isErr()) {
    return binding;
  }
  const liveGeneration =
    binding.value !== null && binding.value.endedAt === null
      ? binding.value.generation
      : null;
  if (
    expectedGeneration !== undefined &&
    liveGeneration !== expectedGeneration
  ) {
    return Trails.Result.err(
      new Trails.ConflictError(
        `Recipient binding generation mismatch: expected ${String(expectedGeneration)}, live ${String(liveGeneration)}`
      )
    );
  }
  return binding;
};

/**
 * An ended binding still names the native conversation, but it grants no
 * delivery authority and its generation can never be reserved again.
 */
const liveBindingOrNull = (
  binding: RuntimeBinding | null
): RuntimeBinding | null =>
  binding !== null && binding.endedAt === null ? binding : null;

export class MessageRepository {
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

  send(input: SendMessageInput): Trails.Result<AddressedMessage, InboxError> {
    if ('replyTo' in input) {
      return Trails.Result.err(
        new Trails.ValidationError('Replies require provenance')
      );
    }
    try {
      return transactionResult(this.database, () =>
        this.sendInTransaction(input)
      );
    } catch (error) {
      return Trails.Result.err(internalError('Could not admit message', error));
    }
  }

  /**
   * Executes message admission inside the caller's already-open SQLite
   * transaction so cross-table writes (such as Attention Queue resolution)
   * commit or roll back atomically with inbox admission.
   */
  sendInCurrentTransaction(
    input: SendMessageInput
  ): Trails.Result<AddressedMessage, InboxError> {
    if ('replyTo' in input) {
      return Trails.Result.err(
        new Trails.ValidationError('Replies require provenance')
      );
    }
    return this.sendInTransaction(input);
  }

  reply(input: {
    activation?: 'inbox_only' | 'request_delivery';
    body: string;
    idempotencyKey: string;
    messageId: string;
    provenance: EvidenceProvenance;
    recipientActorId: string;
  }): Trails.Result<AddressedMessage, InboxError> {
    const provenance = validateProvenance(input.provenance);
    if (provenance.isErr()) {
      return provenance;
    }
    try {
      return transactionResult(this.database, () => {
        const original = this.getMessageInTransaction(input.messageId);
        if (original.isErr()) {
          return original;
        }
        if (original.value.recipientActorId !== input.recipientActorId) {
          return Trails.Result.err(
            new Trails.ConflictError('Only the recipient can reply')
          );
        }
        const reply = this.sendInTransaction({
          activation: input.activation,
          body: input.body,
          hostId: original.value.hostId,
          idempotencyKey: input.idempotencyKey,
          recipientReference: original.value.senderActorId,
          replyTo: original.value.id,
          senderActorId: input.recipientActorId,
        });
        if (reply.isErr()) {
          return reply;
        }
        this.insertFact({
          actorId: input.recipientActorId,
          factType: 'reply',
          messageId: original.value.id,
          provenance: provenance.value,
          relatedMessageId: reply.value.id,
        });
        return reply;
      });
    } catch (error) {
      return Trails.Result.err(internalError('Could not record reply', error));
    }
  }

  getMessage(id: string): Trails.Result<AddressedMessage, InboxError> {
    try {
      return this.getMessageInTransaction(id);
    } catch (error) {
      return Trails.Result.err(internalError('Could not get message', error));
    }
  }

  listInbox(
    recipientActorId: string
  ): Trails.Result<AddressedMessage[], InboxError> {
    try {
      const rows = this.database
        .query<MessageRow, [string]>(
          `${messageSelect} WHERE recipient_actor_id = ? ORDER BY created_at, id`
        )
        .all(recipientActorId);
      return Trails.Result.ok(rows.map(messageFromRow));
    } catch (error) {
      return Trails.Result.err(internalError('Could not list inbox', error));
    }
  }

  recordFact(input: {
    factType: 'ack' | 'read';
    messageId: string;
    provenance: EvidenceProvenance;
    recipientActorId: string;
  }): Trails.Result<MessageFact, InboxError> {
    const provenance = validateProvenance(input.provenance);
    if (provenance.isErr()) {
      return provenance;
    }
    try {
      return transactionResult(this.database, () => {
        const message = this.getMessageInTransaction(input.messageId);
        if (message.isErr()) {
          return message;
        }
        if (message.value.recipientActorId !== input.recipientActorId) {
          return Trails.Result.err(
            new Trails.ConflictError('Only the recipient can record this fact')
          );
        }
        return Trails.Result.ok(
          this.insertFact({
            actorId: input.recipientActorId,
            factType: input.factType,
            messageId: input.messageId,
            provenance: provenance.value,
            relatedMessageId: null,
          })
        );
      });
    } catch (error) {
      return Trails.Result.err(
        internalError(`Could not record message ${input.factType}`, error)
      );
    }
  }

  listFacts(messageId: string): Trails.Result<MessageFact[], InboxError> {
    try {
      const rows = this.database
        .query<FactRow, [string]>(
          `SELECT id, message_id, fact_type, actor_id, provenance_kind,
             provenance_reference, related_message_id, recorded_at
           FROM inbox_message_facts WHERE message_id = ? ORDER BY id`
        )
        .all(messageId);
      return Trails.Result.ok(rows.map(factFromRow));
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not list message facts', error)
      );
    }
  }

  private sendInTransaction(
    input: InternalSendMessageInput
  ): Trails.Result<AddressedMessage, InboxError> {
    const body = validateBody(input.body);
    if (body.isErr()) {
      return body;
    }
    const key = validateBoundedText(
      input.idempotencyKey,
      'idempotency key',
      256
    );
    if (key.isErr()) {
      return key;
    }
    const sender = this.identityStore.getConversation(input.senderActorId);
    if (sender.isErr()) {
      return sender;
    }
    if (sender.value.hostId !== input.hostId) {
      return Trails.Result.err(
        new Trails.ConflictError('Sender does not belong to host')
      );
    }
    const activation = input.activation ?? 'inbox_only';
    const digest = payloadDigest({
      activation,
      body: body.value,
      hostId: input.hostId,
      recipientProvider: input.recipientProvider ?? null,
      recipientReference: input.recipientReference,
      replyTo: input.replyTo ?? null,
      senderActorId: sender.value.id,
    });
    const scope = admissionScope(input);
    const existing = this.findAdmission(scope, key.value);
    if (existing !== null) {
      return existing.payload_digest === digest
        ? Trails.Result.ok(messageFromRow(existing))
        : Trails.Result.err(
            new Trails.ConflictError('Idempotency key has different payload')
          );
    }
    const recipient = this.identityStore.resolveConversation({
      hostId: input.hostId,
      provider: input.recipientProvider,
      reference: input.recipientReference,
    });
    if (recipient.isErr()) {
      return recipient;
    }
    const admissible = this.admissibleRecipient(recipient.value, input.hostId);
    if (admissible.isErr()) {
      return admissible;
    }
    const correlation = this.validateReplyCorrelation(
      input.replyTo,
      sender.value.id,
      recipient.value.id
    );
    if (correlation.isErr()) {
      return correlation;
    }
    const verifiedBinding = verifyExpectedBindingGeneration(
      this.identityStore.currentBinding(recipient.value.id),
      input.expectedRecipientBindingGeneration
    );
    if (verifiedBinding.isErr()) {
      return verifiedBinding;
    }
    const currentBinding = verifiedBinding.value;
    const liveBinding = liveBindingOrNull(currentBinding);
    const nativeKey = this.nativeKey(recipient.value.id, currentBinding);
    if (nativeKey === null) {
      return Trails.Result.err(
        new Trails.ConflictError('Recipient has no native identity')
      );
    }
    const message: AddressedMessage = {
      activation,
      body: body.value,
      createdAt: this.dependencies.clock(),
      hostId: input.hostId,
      id: this.dependencies.messageIdGenerator(),
      idempotencyKey: key.value,
      recipientActorId: recipient.value.id,
      recipientAuthority: liveBinding?.authority ?? null,
      recipientBindingGeneration: liveBinding?.generation ?? null,
      recipientNativeConversationId: nativeKey.nativeConversationId,
      recipientProfileKey: nativeKey.profileKey,
      recipientProvider: nativeKey.provider,
      replyTo: input.replyTo ?? null,
      senderActorId: sender.value.id,
    };
    this.insertMessage(message, scope, digest);
    return Trails.Result.ok(message);
  }

  private getMessageInTransaction(
    id: string
  ): Trails.Result<AddressedMessage, InboxError> {
    const row = this.database
      .query<MessageRow, [string]>(`${messageSelect} WHERE id = ?`)
      .get(id);
    return row === null
      ? Trails.Result.err(new Trails.NotFoundError('Message not found'))
      : Trails.Result.ok(messageFromRow(row));
  }

  private findAdmission(
    scope: string,
    key: string
  ): MessageAdmissionRow | null {
    return this.database
      .query<MessageAdmissionRow, [string, string]>(
        `${messageSelect.replace('FROM inbox_messages', ', payload_digest FROM inbox_messages')}
         WHERE admission_scope = ? AND idempotency_key = ?`
      )
      .get(scope, key);
  }

  private nativeKey(
    conversationId: string,
    currentBinding: NativeKey | null
  ): NativeKey | null {
    if (currentBinding !== null) {
      return currentBinding;
    }
    const row = this.database
      .query<NativeKeyRow, [string]>(
        `SELECT host_id, provider, profile_key, native_conversation_id
         FROM native_keys WHERE conversation_id = ?`
      )
      .get(conversationId);
    return row === null
      ? null
      : {
          hostId: row.host_id,
          nativeConversationId: row.native_conversation_id,
          profileKey: row.profile_key,
          provider: row.provider,
        };
  }

  private admissibleRecipient(
    recipient: { hostId: string; id: string },
    hostId: string
  ): Trails.Result<void, Trails.ConflictError> {
    if (recipient.hostId !== hostId) {
      return Trails.Result.err(
        new Trails.ConflictError('Recipient does not belong to host')
      );
    }
    if (this.identityStore.isConversationArchived(recipient.id)) {
      return Trails.Result.err(
        new Trails.ConflictError('Recipient is archived; unarchive it first')
      );
    }
    return Trails.Result.ok();
  }

  private validateReplyCorrelation(
    replyTo: string | undefined,
    senderActorId: string,
    recipientActorId: string
  ): Trails.Result<void, InboxError> {
    if (replyTo === undefined) {
      return Trails.Result.ok();
    }
    const original = this.getMessageInTransaction(replyTo);
    if (original.isErr()) {
      return original;
    }
    return original.value.recipientActorId === senderActorId &&
      original.value.senderActorId === recipientActorId
      ? Trails.Result.ok()
      : Trails.Result.err(
          new Trails.ConflictError('Reply does not reverse original actors')
        );
  }

  private insertMessage(
    message: AddressedMessage,
    scope: string,
    digest: string
  ): void {
    this.database.run(
      `INSERT INTO inbox_messages(
        id, host_id, sender_actor_id, recipient_actor_id,
        recipient_provider, recipient_profile_key,
        recipient_native_conversation_id, recipient_binding_generation,
        recipient_authority, body, reply_to_message_id, activation,
        admission_scope, idempotency_key, payload_digest, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        message.id,
        message.hostId,
        message.senderActorId,
        message.recipientActorId,
        message.recipientProvider,
        message.recipientProfileKey,
        message.recipientNativeConversationId,
        message.recipientBindingGeneration,
        message.recipientAuthority,
        message.body,
        message.replyTo,
        message.activation,
        scope,
        message.idempotencyKey,
        digest,
        message.createdAt,
      ]
    );
  }

  private insertFact(input: {
    actorId: string;
    factType: 'ack' | 'read' | 'reply';
    messageId: string;
    provenance: EvidenceProvenance;
    relatedMessageId: string | null;
  }): MessageFact {
    if (input.factType === 'reply' && input.relatedMessageId !== null) {
      const existing = this.database
        .query<FactRow, [string, string]>(
          `SELECT id, message_id, fact_type, actor_id, provenance_kind,
             provenance_reference, related_message_id, recorded_at
           FROM inbox_message_facts
           WHERE message_id = ? AND fact_type = 'reply'
             AND related_message_id = ?`
        )
        .get(input.messageId, input.relatedMessageId);
      if (existing !== null) {
        return factFromRow(existing);
      }
    }
    const recordedAt = this.dependencies.clock();
    const inserted = this.database.run(
      `INSERT INTO inbox_message_facts(
        message_id, fact_type, actor_id, provenance_kind,
        provenance_reference, related_message_id, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        input.messageId,
        input.factType,
        input.actorId,
        input.provenance.kind,
        input.provenance.reference,
        input.relatedMessageId,
        recordedAt,
      ]
    );
    return {
      actorId: input.actorId,
      factType: input.factType,
      id: Number(inserted.lastInsertRowid),
      messageId: input.messageId,
      provenance: input.provenance,
      recordedAt,
      relatedMessageId: input.relatedMessageId,
    };
  }
}
