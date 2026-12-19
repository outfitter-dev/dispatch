import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { providerArchiveSchema } from '../inspection/schemas.js';
import { providerArchiveResource } from '../providers/archive.js';
import type {
  ProviderArchiveRegistry,
  ProviderArchiveRequest,
} from '../providers/archive.js';
import { identityStoreResource } from '../services/identity.js';
import { maxArchiveReasonLength } from '../store/identity/archive.js';
import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import type {
  Conversation,
  ConversationArchive,
} from '../store/identity/types.js';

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

const liveBindingMessage =
  'Agent has a live runtime binding; stop it first with `dispatch stop`, or pass force to archive anyway';
const loadingEnrollmentMessage =
  'Agent has an Antigravity delivery in progress; wait for it to finish, or pass force to archive anyway';

const outputFrom = (
  id: string,
  archive: ConversationArchive,
  changed: boolean
): ArchiveOutput => ({ ...archive, changed, id });

/**
 * Whether archiving again should retry provider sync. `unsupported` is
 * retried once an adapter exists, because the earlier request may have been
 * refused only for lack of one or from another host.
 */
const needsProviderSync = (
  archive: ConversationArchive,
  registry: ProviderArchiveRegistry,
  provider: Conversation['provider']
): boolean => {
  const status = archive.providerArchive?.status;
  if (status === undefined || status === 'pending' || status === 'failed') {
    return true;
  }
  return status === 'unsupported' && registry.has(provider);
};

const sameProviderState = (
  before: ConversationArchive,
  after: ConversationArchive
): boolean =>
  before.providerArchive?.status === after.providerArchive?.status &&
  before.providerArchive?.error === after.providerArchive?.error;

const guardLive = (
  identity: IdentityStore,
  conversation: Conversation
): Trails.Result<void, Trails.TrailsError> => {
  const binding = identity.currentBinding(conversation.id);
  if (binding.isErr()) {
    return binding;
  }
  if (binding.value !== null && binding.value.endedAt === null) {
    return Trails.Result.err(new Trails.ConflictError(liveBindingMessage));
  }
  if (identity.hasLoadingEnrollment(conversation.id)) {
    return Trails.Result.err(
      new Trails.ConflictError(loadingEnrollmentMessage)
    );
  }
  return Trails.Result.ok();
};

const providerRequest = (
  action: ProviderArchiveRequest['action'],
  identity: IdentityStore,
  conversation: Conversation,
  context: Trails.TrailContext,
  force: boolean
): ProviderArchiveRequest => {
  const localHostId = identity.localHostId(context.env ?? {});
  return {
    action,
    conversationId: conversation.id,
    force,
    hostId: conversation.hostId,
    localHost:
      localHostId === null ? null : localHostId === conversation.hostId,
    nativeKeys: identity.conversationNativeKeys(conversation.id),
    provider: conversation.provider,
  };
};

const syncArchive = async (
  identity: IdentityStore,
  registry: ProviderArchiveRegistry,
  conversation: Conversation,
  context: Trails.TrailContext,
  force: boolean
): Promise<Trails.Result<ConversationArchive, Trails.TrailsError>> => {
  const outcome = await registry.sync(
    providerRequest('archive', identity, conversation, context, force)
  );
  return identity.recordProviderArchiveSync({
    conversationId: conversation.id,
    outcome,
  });
};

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
    const registry = providerArchiveResource.from(context);
    const conversation = identity.getConversation(input.id);
    if (conversation.isErr()) {
      return conversation;
    }
    // An agent already archived (perhaps forced while live) only retries
    // provider sync, so the live guard applies to the first archive.
    if (!input.force && !identity.isConversationArchived(input.id)) {
      const live = guardLive(identity, conversation.value);
      if (live.isErr()) {
        return live;
      }
    }
    const archived = identity.archiveConversation({
      conversationId: input.id,
      reason: input.reason,
    });
    if (archived.isErr()) {
      return archived;
    }
    const before = archived.value.archive;
    if (
      !input.syncProvider ||
      !needsProviderSync(before, registry, conversation.value.provider)
    ) {
      return Trails.Result.ok(
        outputFrom(input.id, before, archived.value.changed)
      );
    }
    const synced = await syncArchive(
      identity,
      registry,
      conversation.value,
      context,
      input.force
    );
    if (synced.isErr()) {
      return synced;
    }
    return Trails.Result.ok(
      outputFrom(
        input.id,
        synced.value,
        archived.value.changed || !sameProviderState(before, synced.value)
      )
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
      providerRequest('unarchive', identity, conversation.value, context, false)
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
  permit: 'public',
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
  permit: 'public',
  resources: [identityStoreResource, providerArchiveResource],
});
