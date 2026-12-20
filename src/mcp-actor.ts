import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { ACTOR_MCP_CONTEXT_KEY } from './messaging/context.js';
import { actorPermit } from './permits.js';
import {
  resolveActorByLaunchToken,
  waitWithPolling,
} from './runtime/codex-start.js';
import type { BoundActor } from './services/actor.js';
import {
  identityStoreResource,
  resolveIdentityStorePath,
} from './services/identity.js';
import { openIdentityStore } from './store/identity/store.js';
import type { IdentityStore } from './store/identity/store.js';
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
  env: Record<string, string | undefined>,
  options: Readonly<{ identity?: IdentityStore }> = {}
): Trails.Result<ActorMcpBoundary, Trails.ValidationError> => {
  const launchToken = env.DISPATCH_NEXT_LAUNCH_TOKEN?.trim();
  let effectiveEnv = env;
  if (
    !env.DISPATCH_NEXT_ACTOR_ID &&
    launchToken &&
    launchToken.length > 0 &&
    options.identity !== undefined
  ) {
    const resolved = resolveActorByLaunchToken(options.identity, launchToken);
    if (resolved !== null) {
      effectiveEnv = {
        ...env,
        DISPATCH_NEXT_ACTOR_GENERATION: String(resolved.generation),
        DISPATCH_NEXT_ACTOR_ID: resolved.actorId,
        DISPATCH_NEXT_ACTOR_NATIVE_ID: resolved.nativeConversationId,
        DISPATCH_NEXT_ACTOR_PROFILE: resolved.profileKey,
        DISPATCH_NEXT_ACTOR_PROVIDER: resolved.provider,
      };
    }
  }
  const parsed = actorEnvironmentSchema.safeParse(effectiveEnv);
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
        permit: actorPermit('dispatch-actor-mcp'),
      }),
    include: ackMessage === undefined ? ACTOR_MCP_TRAIL_IDS : ['message.ack'],
  });
};

// MCP discovery precedes SessionStart, so a managed actor binds at tool-call time.
export const createManagedActorMcpBoundary = (
  env: Record<string, string | undefined>,
  identity: IdentityStore | undefined = undefined,
  readinessWaitMs = 5000
): Readonly<{
  createContext: () => Promise<Trails.TrailContext>;
  include: readonly string[];
}> => ({
  createContext: async () => {
    const store =
      identity ?? openIdentityStore(resolveIdentityStorePath(env)).unwrap();
    try {
      const boundary = await waitWithPolling(() => {
        const resolved = createActorMcpBoundary(env, { identity: store });
        return resolved.isOk() ? resolved.value : null;
      }, readinessWaitMs);
      return (
        boundary?.createContext() ??
        Trails.createTrailContext({
          env,
          permit: actorPermit('dispatch-actor-mcp'),
        })
      );
    } finally {
      if (identity === undefined) {
        store.close();
      }
    }
  },
  include: ACTOR_MCP_TRAIL_IDS,
});
