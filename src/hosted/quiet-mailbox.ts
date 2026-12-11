import type { Result } from '@ontrails/core';
import { AuthError, trail } from '@ontrails/core';
import { z } from 'zod';

import {
  hostedCorrespondenceReceiptSchema,
  hostedCorrespondenceRequestSchema,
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
const receiptOutput = z.strictObject({
  receipt: hostedCorrespondenceReceiptSchema,
});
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
  call: QuietInvocation,
  receipt: HostedCorrespondenceReceipt
) => {
  if (
    call.dedicatedConversationId &&
    receipt.originConversationId !== call.dedicatedConversationId
  ) {
    throw new AuthError('Receipt is outside the exclusive mailbox grant');
  }
  return receipt;
};

/** Reply uploads belong to the authenticated host boundary and are never exposed here. */
export const createQuietMailboxTrails = (
  service: QuietMailboxService,
  lookup: QuietInvocationLookup
) => ({
  inspect: trail('hosted.message.inspect', {
    description:
      'Inspect one receipt and its authenticated reply without sending a conversation turn',
    async implementation(input, context) {
      const outcome: Result<
        { receipt: HostedCorrespondenceReceipt },
        AuthError
      > = await quietResult(async () => {
        const call = await authorized(lookup, context.permit);
        return {
          receipt: privateReceipt(
            call,
            service.inspect(call.caller, call.capability, input.id)
          ),
        };
      });
      return outcome;
    },
    input: z.strictObject({ id: messageId }),
    intent: 'read',
    output: receiptOutput,
    permit: { scopes: [QUIET_READ_SCOPE] },
  }),
  send: trail('hosted.message.send', {
    description:
      'Admit one addressed message with a stable operation key and recoverable receipt',
    async implementation(input, context) {
      const outcome: Result<
        { receipt: HostedCorrespondenceReceipt },
        AuthError
      > = await quietResult(async () => {
        const call = await authorized(lookup, context.permit);
        return {
          receipt: privateReceipt(
            call,
            service.admit(call.caller, call.capability, input)
          ),
        };
      });
      return outcome;
    },
    input: hostedCorrespondenceRequestSchema,
    intent: 'write',
    output: receiptOutput,
    permit: { scopes: [QUIET_SEND_SCOPE, QUIET_READ_SCOPE] },
  }),
  wait: trail('hosted.message.wait', {
    description:
      'Wait briefly for a reply. A timeout returns the same durable message receipt for later inspection',
    async implementation(input, context) {
      const outcome: Result<
        { receipt: HostedCorrespondenceReceipt; timedOut: boolean },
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
        return { ...result, receipt: privateReceipt(call, result.receipt) };
      });
      return outcome;
    },
    input: z.strictObject({
      id: messageId,
      timeoutMs: z.number().int().min(0).max(10_000).default(10_000),
    }),
    intent: 'read',
    output: z.strictObject({
      receipt: hostedCorrespondenceReceiptSchema,
      timedOut: z.boolean(),
    }),
    permit: { scopes: [QUIET_READ_SCOPE] },
  }),
});
