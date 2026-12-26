import * as Trails from '@ontrails/core';

import type {
  ProviderArchiveOutcome,
  ProviderArchiveRegistry,
  ProviderArchiveRequest,
} from '../providers/archive.js';
import type { IdentityStore } from '../store/identity/store.js';
import type {
  Conversation,
  ProviderArchiveAction,
  ProviderSyncClaim,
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

/** The provider call a caller made last, and what came of it. */
export type ProviderSyncRun = Readonly<{
  action: ProviderArchiveAction;
  outcome: ProviderArchiveOutcome;
}>;

/**
 * Longer than any adapter spends on one native session: Codex kills its
 * command after 15 seconds, and Antigravity makes two 10-second requests. A
 * lease only runs out early for a process that died or was suspended.
 */
const LEASE_MS_PER_SESSION = 30_000;

/** What a caller reports when another call will apply its request. */
export const handedOffOutcome: ProviderArchiveOutcome = {
  reason:
    'Another Dispatch command is already syncing this agent with the provider and applies this change when its call returns; if the provider still differs after a minute, run this command again',
  status: 'pending',
};

const leaseMsFor = (identity: IdentityStore, conversationId: string): number =>
  LEASE_MS_PER_SESSION *
  Math.max(1, identity.conversationNativeKeys(conversationId).length);

/**
 * Records what the provider should show and claims the right to call it. Run
 * it in the transaction that changes the canonical archive. A null claim
 * means a call already in flight applies the request.
 */
export const beginProviderSync = (
  identity: IdentityStore,
  conversationId: string,
  action: ProviderArchiveAction,
  force: boolean
): ReturnType<IdentityStore['beginProviderSync']> =>
  identity.beginProviderSync({
    action,
    conversationId,
    force,
    leaseMs: leaseMsFor(identity, conversationId),
  });

/** The request a provider adapter receives for one conversation. */
const providerArchiveRequest = (
  identity: IdentityStore,
  archiver: ConversationArchiver,
  conversation: Conversation,
  claim: ProviderSyncClaim
): ProviderArchiveRequest => {
  const localHostId = identity.localHostId(archiver.env, archiver.localHostId);
  return {
    action: claim.action,
    conversationId: conversation.id,
    force: claim.force,
    hostId: conversation.hostId,
    localHost:
      localHostId === null ? null : localHostId === conversation.hostId,
    nativeKeys: identity.conversationNativeKeys(conversation.id),
    provider: conversation.provider,
  };
};

/**
 * Calls the provider until it matches the latest request. Each further pass
 * needs another command to have changed the request during the last call.
 */
export const runProviderSync = async (
  identity: IdentityStore,
  archiver: ConversationArchiver,
  conversation: Conversation,
  first: ProviderSyncClaim
): Promise<Trails.Result<ProviderSyncRun, Trails.TrailsError>> => {
  let claim = first;
  for (;;) {
    const outcome = await archiver.registry.sync(
      providerArchiveRequest(identity, archiver, conversation, claim)
    );
    const next = identity.finishProviderSync({
      claim,
      conversationId: conversation.id,
      leaseMs: leaseMsFor(identity, conversation.id),
      outcome,
    });
    if (next.isErr()) {
      return next;
    }
    if (next.value === null) {
      return Trails.Result.ok({ action: claim.action, outcome });
    }
    claim = next.value;
  }
};
