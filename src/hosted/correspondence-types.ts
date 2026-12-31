import { z } from 'zod';

const boundedId = z.string().min(1).max(256);
export const hostedCorrespondenceTargetSchema = z.strictObject({
  bindingGeneration: z.number().int().positive(),
  contractHash: boundedId,
  hostId: boundedId,
  hostIncarnation: boundedId,
  id: boundedId,
  routeFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export const hostedCorrespondenceRequestSchema = z.strictObject({
  body: z.string().min(1).max(16_384),
  expiresAt: z.iso.datetime(),
  operationKey: boundedId,
  targetId: boundedId,
});
export const hostedProviderReceiptSchema = z.strictObject({
  localMessageId: boundedId,
  receiptReference: boundedId,
  state: z.enum(['accepted', 'unknown', 'rejected']),
});
export const hostedCorrespondenceReplySchema = z.strictObject({
  body: z.string().min(1).max(16_384),
  localReplyId: boundedId,
  replyToLocalMessageId: boundedId,
});
export const hostedCorrespondenceRejectionReasonSchema = z.enum([
  'authority_denied',
  'target_changed',
  'expired',
  'contract_mismatch',
  'provider_unavailable',
  // The only reason recorded after provider acceptance: the reply exists on the
  // host but exceeds the hosted reply limit, so it will never be returned.
  'reply_too_large',
]);
export type HostedCorrespondenceRejectionReason = z.infer<
  typeof hostedCorrespondenceRejectionReasonSchema
>;
export const hostedCorrespondenceReceiptSchema = z.strictObject({
  body: z.string().min(1).max(16_384),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  id: boundedId,
  originConversationId: boundedId,
  providerReceipt: hostedProviderReceiptSchema.nullable(),
  rejection: z
    .strictObject({
      reason: hostedCorrespondenceRejectionReasonSchema,
      recordedAt: z.iso.datetime(),
    })
    .nullable()
    .default(null),
  reply: hostedCorrespondenceReplySchema.nullable(),
  reservedAt: z.iso.datetime().nullable(),
  target: hostedCorrespondenceTargetSchema,
});
export const hostedCorrespondenceClaimSchema = z
  .strictObject({
    claimed: z.boolean(),
    /** Gateway-confirmed tombstone. No claim or result is available. */
    expiration: z.enum(['spent', 'unclaimed']).optional(),
    /** What the gateway already recorded when the claim is refused. */
    providerReceipt: hostedProviderReceiptSchema.nullable(),
  })
  .refine((value) =>
    value.expiration
      ? !value.claimed && value.providerReceipt === null
      : !value.claimed || value.providerReceipt === null
  );
export type HostedCorrespondenceClaim = z.infer<
  typeof hostedCorrespondenceClaimSchema
>;
export type HostedCorrespondenceCaller = Readonly<{
  actorId: string;
  grantId: string;
  sessionMarker: string;
  tenantId: string;
}>;
export type HostedCorrespondenceHost = Readonly<{
  hostId: string;
  incarnation: string;
  tenantId: string;
}>;
export type HostedCorrespondenceTarget = z.infer<
  typeof hostedCorrespondenceTargetSchema
>;
export type HostedCorrespondenceRequest = z.infer<
  typeof hostedCorrespondenceRequestSchema
>;
export type HostedCorrespondenceReceipt = z.infer<
  typeof hostedCorrespondenceReceiptSchema
>;
export type HostedCorrespondenceReply = z.infer<
  typeof hostedCorrespondenceReplySchema
>;
export type HostedProviderReceipt = z.infer<typeof hostedProviderReceiptSchema>;

/** Delivered only to an authenticated enrolled host for a final local authority check. */
export const hostedCorrespondenceEnvelopeSchema = z.strictObject({
  actorId: boundedId,
  grantId: boundedId,
  receipt: hostedCorrespondenceReceiptSchema,
  tenantId: boundedId,
});
export type HostedCorrespondenceEnvelope = z.infer<
  typeof hostedCorrespondenceEnvelopeSchema
>;
