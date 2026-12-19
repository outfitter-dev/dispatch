import * as Trails from '@ontrails/core';

import type {
  ProviderArchiveOutcome,
  Provider,
} from '../store/identity/types.js';

export type { ProviderArchiveOutcome } from '../store/identity/types.js';

/** What a provider adapter is told about the conversation it should archive. */
export type ProviderArchiveRequest = Readonly<{
  action: 'archive' | 'unarchive';
  conversationId: string;
  hostId: string;
  nativeKeys: readonly Readonly<{
    nativeConversationId: string;
    profileKey: string;
  }>[];
  provider: Provider;
}>;

/**
 * A provider-native archive adapter. Dispatch's canonical archive is the
 * source of truth; an adapter only mirrors it into the provider's own history.
 * Adapters report failures as outcomes and must not put credentials in them.
 */
export type ProviderArchiveAdapter = Readonly<{
  provider: Provider;
  sync: (request: ProviderArchiveRequest) => Promise<ProviderArchiveOutcome>;
}>;

/** Adapters keyed by provider, so each provider can land on its own. */
export class ProviderArchiveRegistry {
  private readonly adapters: ReadonlyMap<Provider, ProviderArchiveAdapter>;

  constructor(adapters: readonly ProviderArchiveAdapter[] = []) {
    const byProvider = new Map<Provider, ProviderArchiveAdapter>();
    for (const adapter of adapters) {
      if (byProvider.has(adapter.provider)) {
        throw new Trails.InternalError(
          `Duplicate provider archive adapter for ${adapter.provider}`
        );
      }
      byProvider.set(adapter.provider, adapter);
    }
    this.adapters = byProvider;
  }

  has(provider: Provider): boolean {
    return this.adapters.has(provider);
  }

  /** Runs the provider's adapter, or reports that none is registered. */
  async sync(request: ProviderArchiveRequest): Promise<ProviderArchiveOutcome> {
    const adapter = this.adapters.get(request.provider);
    if (adapter === undefined) {
      return {
        reason: `No ${request.provider} archive adapter is registered`,
        status: 'unsupported',
      };
    }
    try {
      return await adapter.sync(request);
    } catch (error) {
      return {
        error:
          error instanceof Error ? error.message : 'Provider archive failed',
        status: 'failed',
      };
    }
  }
}

/** Provider adapters shipped with Dispatch. None are registered yet. */
export const createDefaultProviderArchiveRegistry =
  (): ProviderArchiveRegistry => new ProviderArchiveRegistry();

export const providerArchiveResource = Trails.resource<ProviderArchiveRegistry>(
  'provider.archive',
  {
    create: () => Trails.Result.ok(createDefaultProviderArchiveRegistry()),
    mock: () => createDefaultProviderArchiveRegistry(),
  }
);
