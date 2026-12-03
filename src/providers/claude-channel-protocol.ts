import { z } from 'zod';

// The inbox admits 64 KiB bodies. Leave bounded room for Dispatch's durable
// message correlation and handling instructions around that body.
export const CLAUDE_CHANNEL_MAX_CONTENT_BYTES = 66 * 1024;
// JSON escaping can expand each admitted control byte to six ASCII bytes.
export const CLAUDE_CHANNEL_MAX_REQUEST_BYTES = 400 * 1024;
export const CLAUDE_CHANNEL_MAX_RESPONSE_BYTES = 8 * 1024;

const utf8 = new TextEncoder();
const tokenIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const tokenId = z.string().regex(tokenIdPattern);
export const claudeNativeSessionIdSchema = z.string().regex(uuidPattern);

export const claudeChannelDeliverySchema = z
  .object({
    content: z
      .string()
      .min(1)
      .refine(
        (value) =>
          utf8.encode(value).byteLength <= CLAUDE_CHANNEL_MAX_CONTENT_BYTES
      ),
    deliveryId: tokenId,
    nativeSessionId: claudeNativeSessionIdSchema,
    ownerGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    ownerId: tokenId,
  })
  .strict();

export type ClaudeChannelDeliveryRequest = Readonly<
  z.infer<typeof claudeChannelDeliverySchema>
>;

export type ClaudeChannelMetadata = Readonly<{
  deliveryId: string;
  nativeSessionId: string;
  ownerGeneration: number;
  ownerId: string;
}>;

const acceptedSchema = z
  .object({
    deliveryId: tokenId,
    outcome: z.literal('accepted_pending'),
  })
  .strict();

const rejectedSchema = z
  .object({
    deliveryId: tokenId.optional(),
    outcome: z.literal('rejected'),
    reason: z.enum([
      'invalid_request',
      'not_ready',
      'stale_owner',
      'unauthorized_delivery',
    ]),
  })
  .strict();

const unknownSchema = z
  .object({
    deliveryId: tokenId,
    outcome: z.literal('unknown'),
  })
  .strict();

const responseSchema = z.discriminatedUnion('outcome', [
  acceptedSchema,
  rejectedSchema,
  unknownSchema,
]);

export type ClaudeChannelAccepted = Readonly<z.infer<typeof acceptedSchema>>;
export type ClaudeChannelResponse = Readonly<z.infer<typeof responseSchema>>;

export const parseClaudeChannelDelivery = (
  value: unknown
): ClaudeChannelDeliveryRequest | null => {
  const parsed = claudeChannelDeliverySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

export const parseClaudeChannelResponse = (
  value: unknown
): ClaudeChannelResponse | null => {
  const parsed = responseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

export const parseJson = (text: string): unknown | null => {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return null;
  }
};

export type BoundedText =
  | Readonly<{ ok: true; text: string }>
  | Readonly<{ ok: false }>;

export const readBoundedText = async (
  body: ReadableStream<Uint8Array> | null,
  maximumBytes: number
): Promise<BoundedText> => {
  if (body === null) {
    return { ok: false };
  }
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let byteLength = 0;
  let text = '';
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        text += decoder.decode();
        return { ok: true, text };
      }
      byteLength += next.value.byteLength;
      if (byteLength > maximumBytes) {
        await reader.cancel();
        return { ok: false };
      }
      text += decoder.decode(next.value, { stream: true });
    }
  } catch {
    return { ok: false };
  } finally {
    reader.releaseLock();
  }
};
