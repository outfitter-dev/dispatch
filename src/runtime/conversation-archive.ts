import * as Trails from '@ontrails/core';

import type {
  ProviderArchiveRegistry,
  ProviderArchiveRequest,
} from '../providers/archive.js';
import { hasPendingManagedLaunch } from '../store/identity/launch-reservation.js';
import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import { transactionResult } from '../store/identity/transaction.js';
import type {
  Conversation,
  ConversationArchive,
} from '../store/identity/types.js';

/** The environment used to tell which host this process runs on. */
export type ArchiveEnv = Readonly<Record<string, string | undefined>>;

/**
 * What an archive needs beyond the identity store. `localHostId` names the
 * host this process runs on when the caller already knows it (a server
 * started with `--host-name`); otherwise the host is resolved from `env`.
 */
export type ConversationArchiver = Readonly<{
  env: ArchiveEnv;
  localHostId?: string;
  registry: ProviderArchiveRegistry;
}>;

export type ArchiveConversationResult = Readonly<{
  archive: ConversationArchive;
  changed: boolean;
}>;

const liveBindingMessage =
  'Agent has a live runtime binding; stop it first with `dispatch stop`, or pass force to archive anyway';
const pendingLaunchMessage =
  'Agent has a managed launch in progress; wait for it to finish, or pass force to archive anyway. A launch that was interrupted before Rex answered stays in progress, and force is the way past it';
const loadingEnrollmentMessage =
  'Agent has an Antigravity delivery in progress; wait for it to finish, or pass force to archive anyway';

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
  if (hasPendingManagedLaunch(identity.databaseConnection(), conversation.id)) {
    return Trails.Result.err(new Trails.ConflictError(pendingLaunchMessage));
  }
  if (identity.hasLoadingEnrollment(conversation.id)) {
    return Trails.Result.err(
      new Trails.ConflictError(loadingEnrollmentMessage)
    );
  }
  return Trails.Result.ok();
};

/**
 * Applies the live guard and records the archive in one transaction, so a
 * launch or bind from another process cannot land between the two.
 */
const guardAndArchive = (
  identity: IdentityStore,
  conversation: Conversation,
  input: Readonly<{ force: boolean; reason?: string }>
): ReturnType<IdentityStore['archiveConversation']> => {
  try {
    return transactionResult(identity.databaseConnection(), () => {
      // An agent already archived (perhaps forced while live) only retries
      // provider sync, so the live guard applies to the first archive.
      if (!input.force && !identity.isConversationArchived(conversation.id)) {
        const live = guardLive(identity, conversation);
        if (live.isErr()) {
          return live;
        }
      }
      return identity.archiveConversation({
        conversationId: conversation.id,
        reason: input.reason,
      });
    });
  } catch (error) {
    return Trails.Result.err(internalError('Could not archive agent', error));
  }
};

/** The request a provider adapter receives for one conversation. */
export const providerArchiveRequest = (
  action: ProviderArchiveRequest['action'],
  identity: IdentityStore,
  conversation: Conversation,
  env: ArchiveEnv,
  force: boolean,
  explicitLocalHostId?: string
): ProviderArchiveRequest => {
  const localHostId = identity.localHostId(env, explicitLocalHostId);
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
  archiver: ConversationArchiver,
  conversation: Conversation,
  force: boolean
): Promise<Trails.Result<ConversationArchive, Trails.TrailsError>> => {
  const outcome = await archiver.registry.sync(
    providerArchiveRequest(
      'archive',
      identity,
      conversation,
      archiver.env,
      force,
      archiver.localHostId
    )
  );
  const recorded = identity.recordProviderArchiveSync({
    conversationId: conversation.id,
    outcome,
  });
  if (
    recorded.isErr() &&
    outcome.status === 'synced' &&
    !identity.isConversationArchived(conversation.id)
  ) {
    await archiver.registry.sync(
      providerArchiveRequest(
        'unarchive',
        identity,
        conversation,
        archiver.env,
        false,
        archiver.localHostId
      )
    );
    if (identity.isConversationArchived(conversation.id)) {
      identity.recordProviderArchiveSync({
        conversationId: conversation.id,
        outcome: {
          reason:
            'A provider restore finished after the agent was archived again; archive again to re-sync',
          status: 'pending',
        },
      });
    }
  }
  return recorded;
};

/**
 * Archives a conversation in Dispatch, then mirrors the archive into the
 * provider's own history when asked. The Dispatch archive stands whatever the
 * provider reports; a `pending` or `failed` provider outcome is stored for a
 * later archive or reconcile to retry.
 */
export const archiveConversation = async (
  identity: IdentityStore,
  archiver: ConversationArchiver,
  input: Readonly<{
    conversationId: string;
    force: boolean;
    reason?: string;
    syncProvider: boolean;
  }>
): Promise<Trails.Result<ArchiveConversationResult, Trails.TrailsError>> => {
  const conversation = identity.getConversation(input.conversationId);
  if (conversation.isErr()) {
    return conversation;
  }
  const archived = guardAndArchive(identity, conversation.value, input);
  if (archived.isErr()) {
    return archived;
  }
  const before = archived.value.archive;
  if (
    !input.syncProvider ||
    !needsProviderSync(before, archiver.registry, conversation.value.provider)
  ) {
    return Trails.Result.ok(archived.value);
  }
  const synced = await syncArchive(
    identity,
    archiver,
    conversation.value,
    input.force
  );
  if (synced.isErr()) {
    return synced;
  }
  return Trails.Result.ok({
    archive: synced.value,
    changed: archived.value.changed || !sameProviderState(before, synced.value),
  });
};

export type ProviderArchiveReconciliation = Readonly<{
  checked: number;
  failed: number;
  pending: number;
  skipped: boolean;
  synced: number;
  unsupported: number;
}>;

const stillUnsettled = (
  identity: IdentityStore,
  conversationId: string
): boolean => {
  const archive = identity.getConversationArchive(conversationId);
  if (archive.isErr() || archive.value.archivedAt === null) {
    return false;
  }
  const status = archive.value.providerArchive?.status;
  return status === 'pending' || status === 'failed';
};

/**
 * Retries provider sync for archived conversations on one host whose last
 * outcome was `pending` or `failed`. Settled rows (`synced`, `unsupported`)
 * are never read. When this process is not on the target host, retries are
 * skipped so remote reconciles do not settle retryable rows as `unsupported`.
 * A conversation unarchived before or during a retry keeps its restored state
 * in both Dispatch and the provider.
 */
export const reconcileProviderArchives = async (
  identity: IdentityStore,
  archiver: ConversationArchiver,
  hostId: string
): Promise<ProviderArchiveReconciliation> => {
  const counts = {
    checked: 0,
    failed: 0,
    pending: 0,
    skipped: false,
    synced: 0,
    unsupported: 0,
  };
  // Only the host's own process can reach its provider history. From any
  // other host, or when this process cannot tell which host it is, the adapters would answer `unsupported` and settle a row that
  // is still retryable, so leave the stored outcomes alone.
  if (identity.localHostId(archiver.env, archiver.localHostId) !== hostId) {
    return { ...counts, skipped: true };
  }
  for (const conversationId of identity.unsettledProviderArchives(hostId)) {
    // The list is read once and each provider call is awaited, so an
    // unarchive can land in between. Re-check before calling the provider,
    // so a restored agent is not hidden in the provider again.
    if (!stillUnsettled(identity, conversationId)) {
      continue;
    }
    const conversation = identity.getConversation(conversationId);
    if (conversation.isErr()) {
      continue;
    }
    counts.checked += 1;
    const synced = await syncArchive(
      identity,
      archiver,
      conversation.value,
      false
    );
    if (synced.isErr()) {
      continue;
    }
    const status = synced.value.providerArchive?.status;
    if (status !== undefined) {
      counts[status] += 1;
    }
  }
  return counts;
};
