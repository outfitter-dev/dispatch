import { z } from 'zod';

export const providerSchema = z.enum(['antigravity', 'claude', 'codex']);
export const activationSchema = z.enum(['inbox_only', 'request_delivery']);
export const provenanceSchema = z.object({
  kind: z.enum(['native_tool', 'operator', 'provider_evidence']),
  reference: z.string(),
});

export const messageSchema = z.object({
  activation: activationSchema,
  body: z.string(),
  createdAt: z.string(),
  id: z.string(),
  idempotencyKey: z.string(),
  recipientActorId: z.string(),
  recipientAuthority: z.enum(['manage', 'observe']).nullable(),
  recipientBindingGeneration: z.number().int().nullable(),
  recipientNativeConversationId: z.string(),
  recipientProfileKey: z.string(),
  recipientProvider: providerSchema,
  replyTo: z.string().nullable(),
  senderActorId: z.string(),
  stationId: z.string(),
});

export const factSchema = z.object({
  actorId: z.string(),
  factType: z.enum(['ack', 'read', 'reply']),
  id: z.number().int(),
  messageId: z.string(),
  provenance: provenanceSchema,
  recordedAt: z.string(),
  relatedMessageId: z.string().nullable(),
});

export const attemptSchema = z.object({
  acceptedNativeMessageId: z.string().nullable(),
  acceptedReceiptId: z.string().nullable(),
  attemptScope: z.string(),
  bindingGeneration: z.number().int(),
  id: z.string(),
  idempotencyKey: z.string(),
  messageId: z.string(),
  profileKey: z.string(),
  provider: providerSchema,
  reservedAt: z.string(),
  status: z.enum([
    'accepted_pending',
    'rejected',
    'reserved',
    'submitting',
    'unknown',
  ]),
  submissionStartedAt: z.string().nullable(),
  targetActorId: z.string(),
  targetNativeConversationId: z.string(),
  terminalEvidence: provenanceSchema.nullable(),
  unknownReason: z
    .enum([
      'connection_lost',
      'process_interrupted',
      'provider_result_unavailable',
      'timeout',
    ])
    .nullable(),
});

export const attemptEvidenceSchema = z.object({
  attemptId: z.string(),
  deliveryNotification: z
    .object({
      kind: z.enum(['actual_dispatch', 'legacy_unresolved']),
      recordedAt: z.string(),
      scope: z.string(),
    })
    .nullable(),
  nextAfterReconciliationId: z.number().int().nullable(),
  reconciliations: z.array(
    z.object({
      id: z.number().int(),
      provenance: provenanceSchema,
      recordedAt: z.string(),
      result: z.enum(['consumed', 'not_consumed', 'unknown']),
    })
  ),
  retryDisposition: z
    .object({
      provenance: z.object({
        kind: z.literal('operator'),
        reference: z.string(),
      }),
      recordedAt: z.string(),
    })
    .nullable(),
});

export const operatorActorInput = {
  actorId: z.string().min(1).describe('Logical actor ID for this operation'),
  operatorReference: z
    .string()
    .min(1)
    .max(512)
    .describe('Bounded local operator evidence reference'),
};

export const bodyInput = z
  .string()
  .min(1)
  .max(65_536)
  .describe('Message body, limited to 64 KiB UTF-8 by the store');
export const idempotencyInput = z
  .string()
  .min(1)
  .max(256)
  .describe('Stable idempotency key for this actor and operation');
export const messageIdInput = z.string().min(1).describe('Message ID');
export const pageLimitInput = z
  .number()
  .int()
  .min(1)
  .max(100)
  .default(50)
  .describe('Maximum records to return, from 1 through 100');
