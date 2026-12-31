import { z } from 'zod';

import { hostedCorrespondenceEnvelopeSchema } from './correspondence-types.js';

const sequence = z.number().int().positive();
const identifier = z.string().min(1).max(256);
export const HOST_WIRE_LIMIT = 262_144;
export const hostAdmissionSchema = z
  .strictObject({
    localMessageId: identifier.nullable(),
    reference: identifier,
    state: z.enum(['admitted', 'held', 'rejected']),
  })
  .refine(
    (value) => value.state !== 'admitted' || value.localMessageId !== null
  );
export const hostClientFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    /** Deliver acknowledged operations again, after the gateway was restored. */
    replay: z.literal(true).optional(),
    type: z.literal('resume'),
    version: z.literal(1),
  }),
  z.strictObject({
    generation: sequence,
    type: z.literal('ping'),
    version: z.literal(1),
  }),
  z.strictObject({
    admission: hostAdmissionSchema.nullable(),
    generation: sequence,
    operationId: identifier,
    sequence,
    type: z.literal('admitted'),
    version: z.literal(1),
  }),
]);
export const hostServerFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    generation: sequence,
    type: z.literal('welcome'),
    version: z.literal(1),
  }),
  z.strictObject({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    generation: sequence,
    operationId: identifier,
    sequence,
    type: z.literal('reconcile'),
    version: z.literal(1),
  }),
  z.strictObject({
    envelope: hostedCorrespondenceEnvelopeSchema,
    generation: sequence,
    sequence,
    type: z.literal('delivery'),
    version: z.literal(1),
  }),
  z.strictObject({
    generation: sequence,
    operationId: identifier,
    sequence,
    type: z.literal('acknowledged'),
    version: z.literal(1),
  }),
]);
export type HostClientFrame = z.infer<typeof hostClientFrameSchema>;
export type HostServerFrame = z.infer<typeof hostServerFrameSchema>;

export const readHostJson = async (
  request: Pick<Request, 'body'>,
  maximum = HOST_WIRE_LIMIT
): Promise<unknown> => {
  const reader = request.body?.getReader();
  if (!reader) {
    throw new Error('empty_request');
  }
  let length = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) {
        break;
      }
      length += part.value.byteLength;
      if (length > maximum) {
        await reader.cancel();
        throw new Error('request_too_large');
      }
      parts.push(decoder.decode(part.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join('')) as unknown;
  } finally {
    reader.releaseLock();
  }
};
