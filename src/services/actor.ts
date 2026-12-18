import * as Trails from '@ontrails/core';
import { z } from 'zod';

import type { EvidenceProvenance } from '../store/inbox/types.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { Conversation } from '../store/identity/types.js';

export const boundActorSchema = z.object({
  actorId: z.string().min(1).max(128),
  generation: z.number().int().positive(),
  nativeConversationId: z.string().min(1).max(256),
  profileKey: z.string().min(1).max(128),
  provider: z.enum(['antigravity', 'claude', 'codex']),
});

export type BoundActor = z.infer<typeof boundActorSchema>;

export type ActorPrincipal = Readonly<{
  actorId: string;
  conversation: Conversation;
  provenance: EvidenceProvenance;
}>;

const operatorReferenceSchema = z.string().trim().min(1).max(512);

export class ActorService {
  private readonly identityStore: IdentityStore;

  constructor(identityStore: IdentityStore) {
    this.identityStore = identityStore;
  }

  authorizeBoundActor(
    actor: BoundActor
  ): Trails.Result<ActorPrincipal, Trails.TrailsError> {
    const conversation = this.identityStore.getConversation(actor.actorId);
    if (conversation.isErr()) {
      return conversation;
    }
    const binding = this.identityStore.currentBinding(actor.actorId);
    if (binding.isErr()) {
      return binding;
    }
    if (
      conversation.value.provider !== actor.provider ||
      binding.value === null ||
      binding.value.endedAt !== null ||
      binding.value.authority !== 'manage' ||
      binding.value.generation !== actor.generation ||
      binding.value.nativeConversationId !== actor.nativeConversationId ||
      binding.value.profileKey !== actor.profileKey ||
      binding.value.provider !== actor.provider ||
      binding.value.hostId !== conversation.value.hostId
    ) {
      return Trails.Result.err(
        new Trails.PermissionError('Actor binding is stale or unauthorized')
      );
    }
    return Trails.Result.ok({
      actorId: actor.actorId,
      conversation: conversation.value,
      provenance: {
        kind: 'native_tool',
        reference: `actor-mcp:${actor.actorId}:${actor.provider}:${actor.nativeConversationId}:generation:${actor.generation}`,
      },
    });
  }

  authorizeOperator(
    actorId: string,
    operatorReference: string
  ): Trails.Result<ActorPrincipal, Trails.TrailsError> {
    const reference = operatorReferenceSchema.safeParse(operatorReference);
    if (!reference.success) {
      return Trails.Result.err(
        new Trails.ValidationError('Invalid operator reference')
      );
    }
    const conversation = this.identityStore.getConversation(actorId);
    return conversation.isErr()
      ? conversation
      : Trails.Result.ok({
          actorId,
          conversation: conversation.value,
          provenance: { kind: 'operator', reference: reference.data },
        });
  }
}
