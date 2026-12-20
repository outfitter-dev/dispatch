import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { providerArchiveSchema } from '../inspection/schemas.js';
import { providerArchiveResource } from '../providers/archive.js';
import {
  archiveConversation,
  providerArchiveRequest,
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
    const identity = identityStoreResource.from(context);
    const registry = providerArchiveResource.from(context);
    const conversation = identity.getConversation(input.id);
    if (conversation.isErr()) {
      return conversation;
    }
    const restored = identity.unarchiveConversation(input.id);
    if (restored.isErr()) {
      return restored;
    }
    const output = outputFrom(
      input.id,
      restored.value.archive,
      restored.value.changed
    );
    if (!input.syncProvider || !registry.has(conversation.value.provider)) {
      return Trails.Result.ok(output);
    }
    // The canonical archive is the source of truth, so a provider that cannot
    // restore its own copy does not keep the agent archived in Dispatch. The
    // restore runs even when nothing changed here, so a retry or a session
    // archived only in the provider is still restored.
    const outcome = await registry.sync(
      providerArchiveRequest(
        'unarchive',
        identity,
        conversation.value,
        context.env ?? {},
        false
      )
    );
    // Another process may have archived the agent again while this restore
    // ran, and its archive write may have landed before this restore did.
    // Leave that newer archive pending so archiving again re-syncs it.
    if (identity.isConversationArchived(input.id)) {
      identity.recordProviderArchiveSync({
        conversationId: input.id,
        outcome: {
          reason:
            'A provider restore finished after the agent was archived again; archive again to re-sync',
          status: 'pending',
        },
      });
    }
    return Trails.Result.ok({
      ...output,
      providerArchive: identity.describeProviderOutcome(outcome),
    });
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
