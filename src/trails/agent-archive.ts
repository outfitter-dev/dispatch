import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { providerArchiveSchema } from '../inspection/schemas.js';
import { providerArchiveResource } from '../providers/archive.js';
import {
  archiveConversation,
  unarchiveConversation,
} from '../runtime/conversation-archive.js';
import { identityStoreResource } from '../services/identity.js';
import { maxArchiveReasonLength } from '../store/identity/archive.js';
import { internalError } from '../store/identity/errors.js';
import type { ConversationArchive } from '../store/identity/types.js';
import { dispatchScopes } from '../permits.js';

const conversationIdSchema = z
  .string()
  .regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact canonical agent conversation ID');

const syncProviderSchema = z
  .boolean()
  .default(true)
  .describe(
    'Mirror the change into the provider-native history when supported'
  );

export const agentArchiveOutputSchema = z.object({
  archiveReason: z.string().nullable(),
  archivedAt: z.string().nullable(),
  changed: z.boolean(),
  id: z.string(),
  providerArchive: providerArchiveSchema.nullable(),
});

type ArchiveOutput = z.infer<typeof agentArchiveOutputSchema>;

const outputFrom = (
  id: string,
  archive: ConversationArchive,
  changed: boolean
): ArchiveOutput => ({ ...archive, changed, id });

const archiveAgent = async (
  input: {
    force: boolean;
    id: string;
    reason?: string;
    syncProvider: boolean;
  },
  context: Trails.TrailContext
): Promise<Trails.Result<ArchiveOutput, Trails.TrailsError>> => {
  try {
    const identity = identityStoreResource.from(context);
    const archived = await archiveConversation(
      identity,
      {
        env: context.env ?? {},
        registry: providerArchiveResource.from(context),
      },
      {
        conversationId: input.id,
        force: input.force,
        reason: input.reason,
        syncProvider: input.syncProvider,
      }
    );
    return archived.map((value) =>
      outputFrom(input.id, value.archive, value.changed)
    );
  } catch (error) {
    return Trails.Result.err(internalError('Could not archive agent', error));
  }
};

const unarchiveAgent = async (
  input: { id: string; syncProvider: boolean },
  context: Trails.TrailContext
): Promise<Trails.Result<ArchiveOutput, Trails.TrailsError>> => {
  try {
    const restored = await unarchiveConversation(
      identityStoreResource.from(context),
      {
        env: context.env ?? {},
        registry: providerArchiveResource.from(context),
      },
      { conversationId: input.id, syncProvider: input.syncProvider }
    );
    return restored.map((value) =>
      outputFrom(input.id, value.archive, value.changed)
    );
  } catch (error) {
    return Trails.Result.err(internalError('Could not unarchive agent', error));
  }
};

export const agentArchive = Trails.trail('agent.archive', {
  description:
    'Archive a finished agent so it leaves default listings and refuses new messages while staying readable',
  examples: [
    {
      error: 'NotFoundError',
      input: { id: 'rs_00000000000000000000000001' },
      name: 'Unknown agent',
    },
  ],
  idempotent: true,
  implementation: archiveAgent,
  input: z.object({
    force: z
      .boolean()
      .default(false)
      .describe(
        'Archive even when a live runtime binding or in-flight delivery exists'
      ),
    id: conversationIdSchema,
    reason: z
      .string()
      .trim()
      .min(1)
      .max(maxArchiveReasonLength)
      .optional()
      .describe('Short reason kept with the archive'),
    syncProvider: syncProviderSchema,
  }),
  intent: 'write',
  output: agentArchiveOutputSchema,
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource, providerArchiveResource],
});

export const agentUnarchive = Trails.trail('agent.unarchive', {
  description:
    'Restore an archived agent to default listings and allow messages again',
  examples: [
    {
      error: 'NotFoundError',
      input: { id: 'rs_00000000000000000000000001' },
      name: 'Unknown agent',
    },
  ],
  idempotent: true,
  implementation: unarchiveAgent,
  input: z.object({
    id: conversationIdSchema,
    syncProvider: syncProviderSchema,
  }),
  intent: 'write',
  output: agentArchiveOutputSchema,
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource, providerArchiveResource],
});
