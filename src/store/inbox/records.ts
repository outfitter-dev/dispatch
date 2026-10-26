import type { Provider, RuntimeAuthority } from '../identity/types.js';
import type {
  AddressedMessage,
  AttemptStatus,
  DeliveryAttempt,
  MessageActivation,
  MessageFact,
  ProvenanceKind,
  UnknownReason,
} from './types.js';

export interface MessageRow {
  activation: MessageActivation;
  body: string;
  created_at: string;
  id: string;
  idempotency_key: string;
  recipient_actor_id: string;
  recipient_authority: RuntimeAuthority | null;
  recipient_binding_generation: number | null;
  recipient_native_conversation_id: string;
  recipient_profile_key: string;
  recipient_provider: Provider;
  reply_to_message_id: string | null;
  sender_actor_id: string;
  station_id: string;
}

export interface MessageAdmissionRow extends MessageRow {
  payload_digest: string;
}

export interface FactRow {
  actor_id: string;
  fact_type: 'ack' | 'read' | 'reply';
  id: number;
  message_id: string;
  provenance_kind: ProvenanceKind;
  provenance_reference: string;
  recorded_at: string;
  related_message_id: string | null;
}

export interface AttemptRow {
  accepted_native_message_id: string | null;
  accepted_receipt_id: string | null;
  attempt_scope: string;
  binding_generation: number;
  id: string;
  idempotency_key: string;
  message_id: string;
  profile_key: string;
  provider: Provider;
  reserved_at: string;
  status: AttemptStatus;
  submission_started_at: string | null;
  target_actor_id: string;
  target_native_conversation_id: string;
  terminal_provenance_kind: ProvenanceKind | null;
  terminal_provenance_reference: string | null;
  unknown_reason: UnknownReason | null;
}

export const messageSelect = `SELECT
  id, station_id, sender_actor_id, recipient_actor_id, recipient_provider,
  recipient_profile_key, recipient_native_conversation_id,
  recipient_binding_generation, recipient_authority, body,
  reply_to_message_id, activation, idempotency_key, created_at
  FROM inbox_messages`;

export const attemptSelect = `SELECT
  id, message_id, attempt_scope, idempotency_key, target_actor_id, provider,
  profile_key, target_native_conversation_id, binding_generation, status,
  reserved_at, submission_started_at, accepted_receipt_id,
  accepted_native_message_id, terminal_provenance_kind,
  terminal_provenance_reference, unknown_reason
  FROM inbox_delivery_attempts`;

export const messageFromRow = (row: MessageRow): AddressedMessage => ({
  activation: row.activation,
  body: row.body,
  createdAt: row.created_at,
  id: row.id,
  idempotencyKey: row.idempotency_key,
  recipientActorId: row.recipient_actor_id,
  recipientAuthority: row.recipient_authority,
  recipientBindingGeneration: row.recipient_binding_generation,
  recipientNativeConversationId: row.recipient_native_conversation_id,
  recipientProfileKey: row.recipient_profile_key,
  recipientProvider: row.recipient_provider,
  replyTo: row.reply_to_message_id,
  senderActorId: row.sender_actor_id,
  stationId: row.station_id,
});

export const factFromRow = (row: FactRow): MessageFact => ({
  actorId: row.actor_id,
  factType: row.fact_type,
  id: row.id,
  messageId: row.message_id,
  provenance: {
    kind: row.provenance_kind,
    reference: row.provenance_reference,
  },
  recordedAt: row.recorded_at,
  relatedMessageId: row.related_message_id,
});

export const attemptFromRow = (row: AttemptRow): DeliveryAttempt => ({
  acceptedNativeMessageId: row.accepted_native_message_id,
  acceptedReceiptId: row.accepted_receipt_id,
  attemptScope: row.attempt_scope,
  bindingGeneration: row.binding_generation,
  id: row.id,
  idempotencyKey: row.idempotency_key,
  messageId: row.message_id,
  profileKey: row.profile_key,
  provider: row.provider,
  reservedAt: row.reserved_at,
  status: row.status,
  submissionStartedAt: row.submission_started_at,
  targetActorId: row.target_actor_id,
  targetNativeConversationId: row.target_native_conversation_id,
  terminalEvidence:
    row.terminal_provenance_kind === null ||
    row.terminal_provenance_reference === null
      ? null
      : {
          kind: row.terminal_provenance_kind,
          reference: row.terminal_provenance_reference,
        },
  unknownReason: row.unknown_reason,
});
