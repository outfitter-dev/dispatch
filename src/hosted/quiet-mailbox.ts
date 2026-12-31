import type { Result } from '@ontrails/core';
import { AuthError, trail } from '@ontrails/core';
import { z } from 'zod';

import {
  hostedCorrespondenceReceiptSchema,
  hostedCorrespondenceReplySchema,
  hostedCorrespondenceRequestSchema,
  hostedCorrespondenceTargetSchema,
  hostedProviderReceiptSchema,
} from './correspondence-types.js';
import type {
  HostedCorrespondenceCaller,
  HostedCorrespondenceReceipt,
  HostedCorrespondenceRequest,
} from './correspondence-types.js';
import {
  QUIET_READ_SCOPE,
  QUIET_SEND_SCOPE,
  quietResult,
} from './quiet-context.js';
import type { QuietInvocation } from './quiet-context.js';
import type { QuietInvocationLookup } from './quiet-links.js';

export interface QuietMailboxService {
  admit: (
    caller: HostedCorrespondenceCaller,
    capability: string,
    request: HostedCorrespondenceRequest
  ) => HostedCorrespondenceReceipt;
  inspect: (
    caller: HostedCorrespondenceCaller,
    capability: string,
    id: string
  ) => HostedCorrespondenceReceipt;
  wait: (
    caller: HostedCorrespondenceCaller,
    capability: string,
    id: string,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<{ receipt: HostedCorrespondenceReceipt; timedOut: boolean }>;
}

const messageId = z.string().min(1).max(256);
// Internal receipts keep the frozen route and host IDs for recovery. A connector
// needs the logical destination, status and reply, without the routing evidence.
export const connectorReceiptSchema = hostedCorrespondenceReceiptSchema
  .pick({
    createdAt: true,
    expiresAt: true,
    id: true,
    rejection: true,
    reservedAt: true,
  })
  .extend({
    providerReceipt: hostedProviderReceiptSchema
      .pick({ state: true })
      .strip()
      .nullable(),
    reply: hostedCorrespondenceReplySchema
      .pick({ body: true })
      .strip()
      .nullable(),
    target: hostedCorrespondenceTargetSchema.pick({ id: true }).strip(),
  })
  .strip();
type Receipt = z.infer<typeof connectorReceiptSchema>;
const authorized = async (
  lookup: QuietInvocationLookup,
  permit: Parameters<QuietInvocationLookup>[0]
) => {
  const call = await lookup(permit);
  if (!call.capability && !call.dedicatedConversationId) {
    throw new AuthError(
      'A protected session credential or exclusive mailbox grant is required'
    );
  }
  call.requireSession();
  return call;
};

const privateReceipt = (
  service: QuietMailboxService,
  call: QuietInvocation,
  receipt: HostedCorrespondenceReceipt,
  schema:
    | typeof hostedCorrespondenceReceiptSchema
    | typeof connectorReceiptSchema
) => {
  if (
    call.dedicatedConversationId &&
    receipt.originConversationId !== call.dedicatedConversationId
  ) {
    throw new AuthError('Receipt is outside the exclusive mailbox grant');
  }
  // The handler buffers a response across an async grant lookup. A concurrent
  // purge or rebind must also invalidate that buffered copy.
  call.checkBeforeRelease(() =>
    service.inspect(call.caller, call.capability, receipt.id)
  );
  return schema.parse(receipt);
};

/** Reply uploads belong to the authenticated host boundary and are never exposed here. */
export const createQuietMailboxTrails = (
  service: QuietMailboxService,
  lookup: QuietInvocationLookup,
  receiptSchema:
    | typeof hostedCorrespondenceReceiptSchema
    | typeof connectorReceiptSchema = hostedCorrespondenceReceiptSchema
) => ({
  inspect: trail('hosted.message.inspect', {
    description:
      'Inspect one receipt and its authenticated reply without sending a conversation turn',
    async implementation(input, context) {
      const outcome: Result<{ receipt: Receipt }, AuthError> =
        await quietResult(async () => {
          const call = await authorized(lookup, context.permit);
          return {
            receipt: privateReceipt(
              service,
              call,
              service.inspect(call.caller, call.capability, input.id),
              receiptSchema
            ),
          };
        });
      return outcome;
    },
    input: z.strictObject({ id: messageId }),
    intent: 'read',
    output: z.strictObject({ receipt: receiptSchema }),
    permit: { scopes: [QUIET_READ_SCOPE] },
  }),
  send: trail('hosted.message.send', {
    description:
      'Admit one addressed message with a stable operation key and recoverable receipt',
    async implementation(input, context) {
      const outcome: Result<{ receipt: Receipt }, AuthError> =
        await quietResult(async () => {
          const call = await authorized(lookup, context.permit);
          return {
            receipt: privateReceipt(
              service,
              call,
              service.admit(call.caller, call.capability, input),
              receiptSchema
            ),
          };
        });
      return outcome;
    },
    input: hostedCorrespondenceRequestSchema,
    intent: 'write',
    output: z.strictObject({ receipt: receiptSchema }),
    permit: { scopes: [QUIET_SEND_SCOPE, QUIET_READ_SCOPE] },
  }),
  wait: trail('hosted.message.wait', {
    description:
      'Wait briefly for a reply. A timeout returns the same durable message receipt for later inspection',
    async implementation(input, context) {
      const outcome: Result<
        { receipt: Receipt; timedOut: boolean },
        AuthError
      > = await quietResult(async () => {
        const call = await authorized(lookup, context.permit);
        const result = await service.wait(
          call.caller,
          call.capability,
          input.id,
          input.timeoutMs,
          context.abortSignal
        );
        return {
          ...result,
          receipt: privateReceipt(service, call, result.receipt, receiptSchema),
        };
      });
      return outcome;
    },
    input: z.strictObject({
      id: messageId,
      timeoutMs: z.number().int().min(0).max(10_000).default(10_000),
    }),
    intent: 'read',
    output: z.strictObject({
      receipt: receiptSchema,
      timedOut: z.boolean(),
    }),
    permit: { scopes: [QUIET_READ_SCOPE] },
  }),
});
