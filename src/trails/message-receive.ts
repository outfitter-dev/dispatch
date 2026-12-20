import { PermissionError, Result, trail } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';

import {
  acknowledgeMessage,
  readMessage,
  replyMessage,
} from '../messaging/actions.js';
import { operatorPrincipal, withBoundActor } from '../messaging/context.js';
import {
  activationSchema,
  bodyInput,
  factSchema,
  idempotencyInput,
  messageIdInput,
  messageSchema,
  operatorActorInput,
} from '../messaging/schemas.js';
import { identityStoreResource } from '../services/identity.js';
import { inboxServicesFrom } from '../services/inbox.js';
import { dispatchScopes } from '../permits.js';

const factFields = { messageId: messageIdInput };
const factOutput = z.object({ fact: factSchema });
const replyFields = {
  activation: activationSchema
    .default('inbox_only')
    .describe('Store only or request a later delivery attempt'),
  body: bodyInput,
  idempotencyKey: idempotencyInput,
  messageId: messageIdInput,
};
const replyOutput = z.object({ message: messageSchema });

const operatorFactTrail = (id: 'message.ack' | 'message.read') =>
  trail(id, {
    description: `${id === 'message.read' ? 'Record a read fact' : 'Acknowledge a message'} as an explicit local operator`,
    examples: [
      {
        error: 'NotFoundError',
        input: {
          actorId: 'rs_00000000000000000000000001',
          messageId: 'missing',
          operatorReference: 'operator/example',
        },
        name: 'Missing local actor',
      },
    ],
    implementation: (
      input,
      context
    ): Result<z.infer<typeof factOutput>, TrailsError> => {
      const resolved = inboxServicesFrom(context);
      if (resolved.isErr()) {
        return resolved;
      }
      const services = resolved.value;
      const actor = operatorPrincipal(services, context, input);
      if (actor.isErr()) {
        return actor;
      }
      const result =
        id === 'message.read'
          ? readMessage(services, actor.value, input.messageId)
          : acknowledgeMessage(services, actor.value, input.messageId);
      return result.isErr()
        ? Result.err(result.error)
        : Result.ok({ fact: result.value });
    },
    input: z.object({ ...operatorActorInput, ...factFields }),
    intent: 'write',
    meta: { correspondenceFact: id === 'message.read' ? 'read' : 'ack' },
    output: factOutput,
    permit: { scopes: [dispatchScopes.message] },
    resources: [identityStoreResource],
  });

const actorFactTrail = (id: 'message.ack' | 'message.read') =>
  trail(id, {
    description: `${id === 'message.read' ? 'Record a read fact' : 'Acknowledge a message'} as the actor bound to this MCP process`,
    implementation: (
      input,
      context
    ): Result<z.infer<typeof factOutput>, TrailsError> => {
      const ackMessage = context.env?.DISPATCH_NEXT_ACTOR_ACK_MESSAGE;
      if (
        ackMessage !== undefined &&
        (id !== 'message.ack' || input.messageId !== ackMessage)
      ) {
        return Result.err(
          new PermissionError('Actor MCP is scoped to the delivery ACK')
        );
      }
      const resolved = inboxServicesFrom(context);
      if (resolved.isErr()) {
        return resolved;
      }
      const services = resolved.value;
      return withBoundActor(services, context, (actor) => {
        const result =
          id === 'message.read'
            ? readMessage(services, actor, input.messageId)
            : acknowledgeMessage(services, actor, input.messageId);
        return result.isErr()
          ? Result.err(result.error)
          : Result.ok({ fact: result.value });
      });
    },
    input: z.object(factFields),
    intent: 'write',
    meta: { correspondenceFact: id === 'message.read' ? 'read' : 'ack' },
    output: factOutput,
    permit: { scopes: [dispatchScopes.message] },
    resources: [identityStoreResource],
  });

export const messageRead = operatorFactTrail('message.read');
export const messageAck = operatorFactTrail('message.ack');
export const createActorMessageRead = () => actorFactTrail('message.read');
export const createActorMessageAck = () => actorFactTrail('message.ack');

export const messageReply = trail('message.reply', {
  description: 'Reply to an actor-owned message as an explicit local operator',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        actorId: 'rs_00000000000000000000000001',
        body: 'Response',
        idempotencyKey: 'example-reply',
        messageId: 'missing',
        operatorReference: 'operator/example',
      },
      name: 'Missing local actor',
    },
  ],
  implementation: (
    input,
    context
  ): Result<z.infer<typeof replyOutput>, TrailsError> => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const replied = replyMessage(services, actor.value, input);
    return replied.isErr()
      ? Result.err(replied.error)
      : Result.ok({ message: replied.value });
  },
  input: z.object({ ...operatorActorInput, ...replyFields }),
  intent: 'write',
  output: replyOutput,
  permit: { scopes: [dispatchScopes.message] },
  resources: [identityStoreResource],
});

export const createActorMessageReply = () =>
  trail('message.reply', {
    description: 'Reply as the actor bound to this MCP process',
    implementation: (
      input,
      context
    ): Result<z.infer<typeof replyOutput>, TrailsError> => {
      const resolved = inboxServicesFrom(context);
      if (resolved.isErr()) {
        return resolved;
      }
      const services = resolved.value;
      return withBoundActor(services, context, (actor) => {
        const replied = replyMessage(services, actor, input);
        return replied.isErr()
          ? Result.err(replied.error)
          : Result.ok({ message: replied.value });
      });
    },
    input: z.object(replyFields),
    intent: 'write',
    output: replyOutput,
    permit: { scopes: [dispatchScopes.message] },
    resources: [identityStoreResource],
  });
