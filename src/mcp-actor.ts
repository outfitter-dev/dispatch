import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { ACTOR_MCP_CONTEXT_KEY } from './messaging/context.js';
import type { BoundActor } from './services/actor.js';
import { identityStoreResource } from './services/identity.js';
import { createActorInboxList } from './trails/inbox-list.js';
import {
  createActorMessageAck,
  createActorMessageRead,
  createActorMessageReply,
} from './trails/message-receive.js';
import { createActorMessageSend } from './trails/message-send.js';
import { createActorMessageShow } from './trails/message-show.js';

const actorEnvironmentSchema = z.object({
  DISPATCH_NEXT_ACTOR_ACK_MESSAGE: z.string().min(1).max(128).optional(),
  DISPATCH_NEXT_ACTOR_GENERATION: z.coerce.number().int().positive(),
  DISPATCH_NEXT_ACTOR_ID: z.string().min(1).max(128),
  DISPATCH_NEXT_ACTOR_NATIVE_ID: z.string().min(1).max(256),
  DISPATCH_NEXT_ACTOR_PROFILE: z.string().min(1).max(128).default('default'),
  DISPATCH_NEXT_ACTOR_PROVIDER: z.enum(['antigravity', 'claude', 'codex']),
});

export const ACTOR_MCP_TRAIL_IDS = [
  'inbox.list',
  'message.show',
  'message.read',
  'message.reply',
  'message.ack',
  'message.send',
] as const;

export const actorMessagingApp = Trails.topo(
  'dispatch-next',
  {
    inboxList: createActorInboxList(),
    messageAck: createActorMessageAck(),
    messageRead: createActorMessageRead(),
    messageReply: createActorMessageReply(),
    messageSend: createActorMessageSend(),
    messageShow: createActorMessageShow(),
  },
  { identityStoreResource }
);

export type ActorMcpBoundary = Readonly<{
  actor: BoundActor;
  createContext: () => Trails.TrailContext;
  include: readonly string[];
}>;

export const createActorMcpBoundary = (
  env: Record<string, string | undefined>
): Trails.Result<ActorMcpBoundary, Trails.ValidationError> => {
  const parsed = actorEnvironmentSchema.safeParse(env);
  if (!parsed.success) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Actor MCP requires actor ID, native ID, generation, and provider'
      )
    );
  }
  const actor = {
    actorId: parsed.data.DISPATCH_NEXT_ACTOR_ID,
    generation: parsed.data.DISPATCH_NEXT_ACTOR_GENERATION,
    nativeConversationId: parsed.data.DISPATCH_NEXT_ACTOR_NATIVE_ID,
    profileKey: parsed.data.DISPATCH_NEXT_ACTOR_PROFILE,
    provider: parsed.data.DISPATCH_NEXT_ACTOR_PROVIDER,
  };
  const ackMessage = parsed.data.DISPATCH_NEXT_ACTOR_ACK_MESSAGE;
  if (actor.provider === 'antigravity' && ackMessage === undefined) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Antigravity MCP requires an exact message for ACK'
      )
    );
  }
  return Trails.Result.ok({
    actor,
    createContext: () =>
      Trails.createTrailContext({
        env,
        extensions: { [ACTOR_MCP_CONTEXT_KEY]: actor },
      }),
    include: ackMessage === undefined ? ACTOR_MCP_TRAIL_IDS : ['message.ack'],
  });
};
