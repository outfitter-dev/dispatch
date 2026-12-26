import { Result, trail } from '@ontrails/core';
import type { TrailContext, TrailsError } from '@ontrails/core';
import { z } from 'zod';

import {
  automaticDeliveryOf,
  automaticDeliveryStates,
} from '../daemon/automatic-delivery.js';
import { sendMessage } from '../messaging/actions.js';
import {
  activationSchema,
  bodyInput,
  idempotencyInput,
  messageSchema,
  operatorActorInput,
  providerSchema,
} from '../messaging/schemas.js';
import { operatorPrincipal, withBoundActor } from '../messaging/context.js';
import { identityStoreResource } from '../services/identity.js';
import { inboxServicesFrom } from '../services/inbox.js';
import type { InboxServices } from '../services/inbox.js';
import type { AddressedMessage } from '../store/inbox/types.js';
import { dispatchScopes } from '../permits.js';

const sendFields = {
  activation: activationSchema
    .default('inbox_only')
    .describe('Store only or request a later delivery attempt'),
  body: bodyInput,
  idempotencyKey: idempotencyInput,
  recipientProvider: providerSchema
    .optional()
    .describe(
      'Provider discriminator when the recipient reference is ambiguous'
    ),
  recipientReference: z
    .string()
    .min(1)
    .describe(
      'Recipient canonical logical ID, unique logical ID prefix, or alias in the sender host. <host>/<alias> also works and must name the sender host'
    ),
};

const output = z.object({
  automaticDelivery: z
    .enum(automaticDeliveryStates)
    .describe(
      'What a running Dispatch server for this host does with the message by itself. It does not check that one is running. sender_not_approved and recipient_not_reachable leave the message waiting in the inbox'
    ),
  message: messageSchema,
});

const sentOutput = (
  services: InboxServices,
  context: TrailContext,
  message: AddressedMessage
): z.infer<typeof output> => ({
  automaticDelivery: automaticDeliveryOf(
    services.identityStore.databaseConnection(),
    new Set(
      (context.env?.DISPATCH_AUTO_DELIVERY_SENDERS ?? '')
        .split(',')
        .map((sender) => sender.trim())
    ),
    message
  ),
  message,
});

export const messageSend = trail('message.send', {
  description: 'Admit one addressed message as an explicit local operator',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        actorId: 'rs_00000000000000000000000001',
        body: 'Hello',
        idempotencyKey: 'example-send',
        operatorReference: 'operator/example',
        recipientReference: 'recipient',
      },
      name: 'Missing local actor',
    },
  ],
  implementation: (
    input,
    context
  ): Result<z.infer<typeof output>, TrailsError> => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const sent = sendMessage(services, actor.value, input);
    return sent.isErr()
      ? Result.err(sent.error)
      : Result.ok(sentOutput(services, context, sent.value));
  },
  input: z.object({ ...operatorActorInput, ...sendFields }),
  intent: 'write',
  output,
  permit: { scopes: [dispatchScopes.message] },
  resources: [identityStoreResource],
});

export const createActorMessageSend = () =>
  trail('message.send', {
    description: 'Send one message as the actor bound to this MCP process',
    implementation: (
      input,
      context
    ): Result<z.infer<typeof output>, TrailsError> => {
      const resolved = inboxServicesFrom(context);
      if (resolved.isErr()) {
        return resolved;
      }
      const services = resolved.value;
      return withBoundActor(services, context, (actor) => {
        const sent = sendMessage(services, actor, input);
        return sent.isErr()
          ? Result.err(sent.error)
          : Result.ok(sentOutput(services, context, sent.value));
      });
    },
    input: z.object(sendFields),
    intent: 'write',
    output,
    permit: { scopes: [dispatchScopes.message] },
    resources: [identityStoreResource],
  });
