import type { Result, TrailsError } from '@ontrails/core';
import { z } from 'zod';

import type { IdentityStore } from '../store/identity/store.js';

/** Input for reads. Trails that change an agent take only its canonical ID. */
export const agentReferenceSchema = z
  .string()
  .min(1)
  .max(256)
  .describe(
    'Agent to read: canonical rs_ ID, a unique prefix of it, or an alias. Write <host>/<alias>, or <host>/<provider>/<alias> when providers share the alias'
  );

/** Turns a reference into the canonical ID that the read then uses. */
export const resolveAgentReference = (
  identity: IdentityStore,
  reference: string
): Result<string, TrailsError> =>
  identity
    .resolveConversation({ reference })
    .map((conversation) => conversation.id);
