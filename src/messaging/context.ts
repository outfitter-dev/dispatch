import * as Trails from '@ontrails/core';

import { ActorService, boundActorSchema } from '../services/actor.js';
import type { ActorPrincipal } from '../services/actor.js';
import type { InboxServices } from '../services/inbox.js';
import { internalError } from '../store/identity/errors.js';
import { transactionResult } from '../store/identity/transaction.js';

export const ACTOR_MCP_CONTEXT_KEY = 'dispatch-next.actor-mcp' as const;

export const operatorPrincipal = (
  services: InboxServices,
  context: Trails.TrailContext,
  input: Readonly<{ actorId: string; operatorReference: string }>
): Trails.Result<ActorPrincipal, Trails.TrailsError> => {
  if (context.extensions?.[Trails.SURFACE_KEY] === 'mcp') {
    return Trails.Result.err(
      new Trails.PermissionError('Operator messaging trails are CLI-only')
    );
  }
  return new ActorService(services.identityStore).authorizeOperator(
    input.actorId,
    input.operatorReference
  );
};

export const withBoundActor = <TValue>(
  services: InboxServices,
  context: Trails.TrailContext,
  operation: (
    actor: ActorPrincipal
  ) => Trails.Result<TValue, Trails.TrailsError>
): Trails.Result<TValue, Trails.TrailsError> => {
  if (context.extensions?.[Trails.SURFACE_KEY] !== 'mcp') {
    return Trails.Result.err(
      new Trails.PermissionError('Actor messaging trails require MCP')
    );
  }
  const parsed = boundActorSchema.safeParse(
    context.extensions?.[ACTOR_MCP_CONTEXT_KEY]
  );
  if (!parsed.success) {
    return Trails.Result.err(
      new Trails.PermissionError('Actor MCP context is not bound')
    );
  }
  try {
    return transactionResult(
      services.identityStore.databaseConnection(),
      () => {
        const actor = new ActorService(
          services.identityStore
        ).authorizeBoundActor(parsed.data);
        return actor.isErr() ? actor : operation(actor.value);
      }
    );
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not execute actor operation', error)
    );
  }
};
