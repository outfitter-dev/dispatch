import type { Provider, RuntimeAuthority } from '../identity/types.js';

export type MessageActivation = 'inbox_only' | 'request_delivery';
export type ProvenanceKind = 'native_tool' | 'operator' | 'provider_evidence';
export type AttemptStatus =
  | 'accepted_pending'
  | 'rejected'
  | 'reserved'
  | 'submitting'
  | 'unknown';
export type ReconciliationResult = 'consumed' | 'not_consumed' | 'unknown';
export type UnknownReason =
  | 'connection_lost'
  | 'process_interrupted'
  | 'provider_result_unavailable'
  | 'timeout';

export type EvidenceProvenance = Readonly<{
  kind: ProvenanceKind;
  reference: string;
}>;

export type OperatorProvenance = Readonly<{
  kind: 'operator';
  reference: string;
}>;

export type AddressedMessage = Readonly<{
  activation: MessageActivation;
  body: string;
  createdAt: string;
  id: string;
  idempotencyKey: string;
  recipientActorId: string;
  recipientAuthority: RuntimeAuthority | null;
  recipientBindingGeneration: number | null;
  recipientNativeConversationId: string;
  recipientProfileKey: string;
  recipientProvider: Provider;
  replyTo: string | null;
  senderActorId: string;
  stationId: string;
}>;

export type MessageFact = Readonly<{
  actorId: string;
  factType: 'ack' | 'read' | 'reply';
  id: number;
  messageId: string;
  provenance: EvidenceProvenance;
  recordedAt: string;
  relatedMessageId: string | null;
}>;

export type DeliveryAttempt = Readonly<{
  acceptedNativeMessageId: string | null;
  acceptedReceiptId: string | null;
  attemptScope: string;
  bindingGeneration: number;
  id: string;
  idempotencyKey: string;
  messageId: string;
  profileKey: string;
  provider: Provider;
  reservedAt: string;
  status: AttemptStatus;
  submissionStartedAt: string | null;
  targetActorId: string;
  targetNativeConversationId: string;
  terminalEvidence: EvidenceProvenance | null;
  unknownReason: UnknownReason | null;
}>;

export type AttemptReconciliationEvidence = Readonly<{
  id: number;
  provenance: EvidenceProvenance;
  recordedAt: string;
  result: ReconciliationResult;
}>;

export type AttemptEvidencePage = Readonly<{
  attemptId: string;
  deliveryNotification: Readonly<{
    kind: 'actual_dispatch' | 'legacy_unresolved';
    recordedAt: string;
    scope: string;
  }> | null;
  nextAfterReconciliationId: number | null;
  reconciliations: readonly AttemptReconciliationEvidence[];
  retryDisposition: Readonly<{
    provenance: OperatorProvenance;
    recordedAt: string;
  }> | null;
}>;

export type SendMessageInput = Readonly<{
  activation?: MessageActivation;
  body: string;
  expectedRecipientBindingGeneration?: number | null;
  idempotencyKey: string;
  recipientProvider?: Provider;
  recipientReference: string;
  senderActorId: string;
  stationId: string;
}>;

export type InboxStoreDependencies = Readonly<{
  attemptIdGenerator: () => string;
  clock: () => string;
  messageIdGenerator: () => string;
}>;
