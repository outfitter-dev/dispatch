import * as Trails from '@ontrails/core';

import type { ProviderArchiveRegistry } from '../providers/archive.js';
import { hasPendingManagedLaunch } from '../store/identity/launch-reservation.js';
import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import { transactionResult } from '../store/identity/transaction.js';
import type {
  Conversation,
  ConversationArchive,
  ProviderSyncClaim,
} from '../store/identity/types.js';
import {
  beginProviderSync,
  handedOffOutcome,
  runProviderSync,
} from './provider-archive-sync.js';
import type {
  ConversationArchiver,
  ProviderSyncRun,
} from './provider-archive-sync.js';

export type { ConversationArchiver } from './provider-archive-sync.js';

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
 * A canonical change together with its provider sync: `none` when the
 * provider is not to be called, `handed-off` when a call already in flight
 * applies the change, otherwise the claim to call the provider with.
 */
type Transition = Readonly<{
  archive: ConversationArchive;
  changed: boolean;
  sync: ProviderSyncClaim | 'handed-off' | 'none';
}>;

/**
 * Applies the live guard, records the archive and claims its provider sync in
 * one transaction, so a launch or bind from another process cannot land in
 * between, and a provider call in flight sees all of the change or none.
 */
const guardAndArchive = (
  identity: IdentityStore,
  registry: ProviderArchiveRegistry,
  conversation: Conversation,
  input: Readonly<{ force: boolean; reason?: string; syncProvider: boolean }>
): Trails.Result<Transition, Trails.TrailsError> => {
  try {
    return transactionResult<Transition, Trails.TrailsError>(
      identity.databaseConnection(),
      () => {
        // An agent already archived (perhaps forced while live) only retries
        // provider sync, so the live guard applies to the first archive.
        if (!input.force && !identity.isConversationArchived(conversation.id)) {
          const live = guardLive(identity, conversation);
          if (live.isErr()) {
            return live;
          }
        }
        const archived = identity.archiveConversation({
          conversationId: conversation.id,
          reason: input.reason,
        });
        if (archived.isErr()) {
          return archived;
        }
        if (
          !input.syncProvider ||
          !needsProviderSync(
            archived.value.archive,
            registry,
            conversation.provider
          )
        ) {
          return Trails.Result.ok({ ...archived.value, sync: 'none' });
        }
        return beginProviderSync(
          identity,
          conversation.id,
          'archive',
          input.force
        ).map((claim) => ({ ...archived.value, sync: claim ?? 'handed-off' }));
      }
    );
  } catch (error) {
    return Trails.Result.err(internalError('Could not archive agent', error));
  }
};

/** The archive after its sync, or why the agent is no longer archived. */
const archiveAfterSync = (
  identity: IdentityStore,
  conversationId: string,
  run: ProviderSyncRun | null
): Trails.Result<ConversationArchive, Trails.TrailsError> => {
  // A later archive can land after this call restored the provider, including
  // one that skips provider sync and leaves the last action as `unarchive`.
  const current = identity.getConversationArchive(conversationId);
  if (!(current.isOk() && current.value.archivedAt === null)) {
    return current;
  }
  if (run?.action === 'unarchive') {
    const { error } = identity.describeProviderOutcome(run.outcome);
    return Trails.Result.err(
      new Trails.ConflictError(
        run.outcome.status === 'synced'
          ? 'Agent was unarchived while it was being archived; its provider copy was restored'
          : `Agent was unarchived while it was being archived, and its provider copy could not be restored (${error}); unarchive it again to retry`
      )
    );
  }
  return Trails.Result.err(
    new Trails.ConflictError('Agent was unarchived while it was being archived')
  );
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
  const archived = guardAndArchive(
    identity,
    archiver.registry,
    conversation.value,
    input
  );
  if (archived.isErr()) {
    return archived;
  }
  const { archive: before, changed, sync } = archived.value;
  if (sync === 'none') {
    return Trails.Result.ok({ archive: before, changed });
  }
  if (sync === 'handed-off') {
    return Trails.Result.ok({
      archive: {
        ...before,
        providerArchive: identity.describeProviderOutcome(handedOffOutcome),
      },
      changed,
    });
  }
  const run = await runProviderSync(
    identity,
    archiver,
    conversation.value,
    sync
  );
  if (run.isErr()) {
    return run;
  }
  return archiveAfterSync(identity, conversation.value.id, run.value).map(
    (archive) => ({
      archive,
      changed: changed || !sameProviderState(before, archive),
    })
  );
};

const restoreAndClaim = (
  identity: IdentityStore,
  conversationId: string,
  syncProvider: boolean
): Trails.Result<Transition, Trails.TrailsError> => {
  try {
    return transactionResult<Transition, Trails.TrailsError>(
      identity.databaseConnection(),
      () => {
        const restored = identity.unarchiveConversation(conversationId);
        if (restored.isErr()) {
          return restored;
        }
        if (!syncProvider) {
          return Trails.Result.ok({ ...restored.value, sync: 'none' });
        }
        // The provider is asked even when nothing changed here, so a retry or
        // a session archived only in the provider is still restored.
        return beginProviderSync(
          identity,
          conversationId,
          'unarchive',
          false
        ).map((claim) => ({ ...restored.value, sync: claim ?? 'handed-off' }));
      }
    );
  } catch (error) {
    return Trails.Result.err(internalError('Could not unarchive agent', error));
  }
};

/**
 * Restores a conversation in Dispatch, then in the provider when asked. The
 * canonical archive is the source of truth, so a provider that cannot restore
 * its own copy does not keep the agent archived in Dispatch. An active agent
 * stores no provider state, so the provider outcome is only returned.
 */
export const unarchiveConversation = async (
  identity: IdentityStore,
  archiver: ConversationArchiver,
  input: Readonly<{ conversationId: string; syncProvider: boolean }>
): Promise<Trails.Result<ArchiveConversationResult, Trails.TrailsError>> => {
  const conversation = identity.getConversation(input.conversationId);
  if (conversation.isErr()) {
    return conversation;
  }
  const restored = restoreAndClaim(
    identity,
    input.conversationId,
    input.syncProvider && archiver.registry.has(conversation.value.provider)
  );
  if (restored.isErr()) {
    return restored;
  }
  const { archive, changed, sync } = restored.value;
  if (sync === 'none') {
    return Trails.Result.ok({ archive, changed });
  }
  let outcome = handedOffOutcome;
  if (sync !== 'handed-off') {
    const run = await runProviderSync(
      identity,
      archiver,
      conversation.value,
      sync
    );
    if (run.isErr()) {
      return run;
    }
    // The agent may have been archived again meanwhile; report that archive
    // rather than a restore that no longer holds.
    const current = identity.getConversationArchive(input.conversationId);
    if (current.isErr() || current.value.archivedAt !== null) {
      return current.map((value) => ({ archive: value, changed }));
    }
    ({ outcome } = run.value);
  }
  return Trails.Result.ok({
    archive: {
      ...archive,
      providerArchive: identity.describeProviderOutcome(outcome),
    },
    changed,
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

/** Claims a retry, or returns `none` when the archive no longer needs it. */
const claimRetry = (
  identity: IdentityStore,
  conversationId: string
): Trails.Result<Transition['sync'], Trails.TrailsError> => {
  try {
    return transactionResult<Transition['sync'], Trails.TrailsError>(
      identity.databaseConnection(),
      () =>
        stillUnsettled(identity, conversationId)
          ? beginProviderSync(identity, conversationId, 'archive', false).map(
              (claim) => claim ?? 'handed-off'
            )
          : Trails.Result.ok('none')
    );
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not retry provider archive', error)
    );
  }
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
    // unarchive can land in between. Re-check while claiming the sync, so a
    // restored agent is not hidden in the provider again.
    const conversation = identity.getConversation(conversationId);
    if (conversation.isErr()) {
      continue;
    }
    const sync = claimRetry(identity, conversationId);
    if (sync.isErr() || sync.value === 'none') {
      continue;
    }
    counts.checked += 1;
    if (sync.value === 'handed-off') {
      counts.pending += 1;
      continue;
    }
    const run = await runProviderSync(
      identity,
      archiver,
      conversation.value,
      sync.value
    );
    if (run.isErr()) {
      continue;
    }
    const { action, outcome } = run.value;
    if (
      action === 'archive' &&
      !identity.isConversationArchived(conversationId)
    ) {
      continue;
    }
    // A restore that worked leaves no archive to count; one that did not
    // leaves the provider copy hidden, so it counts as unsettled.
    if (action === 'archive' || outcome.status !== 'synced') {
      counts[outcome.status] += 1;
    }
  }
  return counts;
};
