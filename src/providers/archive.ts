import * as Trails from '@ontrails/core';

import { createAntigravityArchiveAdapter } from './antigravity-archive.js';
import { createClaudeArchiveAdapter } from './claude-archive.js';
import { createCodexArchiveAdapter } from './codex-archive.js';

import type {
  ProviderArchiveAction,
  ProviderArchiveOutcome,
  Provider,
} from '../store/identity/types.js';

export type { ProviderArchiveOutcome } from '../store/identity/types.js';

/** What a provider adapter is told about the conversation it should archive. */
export type ProviderArchiveRequest = Readonly<{
  action: ProviderArchiveAction;
  conversationId: string;
  /**
   * Whether the operator forced the archive past Dispatch's live guards.
   * Adapters that can see a running native session skip that check too.
   */
  force: boolean;
  hostId: string;
  /**
   * Whether the conversation's host is the one this process runs on, or null
   * when this process's local host could not be resolved.
   */
  localHost: boolean | null;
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

type ArchiveEnv = Readonly<Record<string, string | undefined>>;

/** Provider adapters shipped with Dispatch, configured from the environment. */
export const createDefaultProviderArchiveRegistry = (
  env: ArchiveEnv = {}
): ProviderArchiveRegistry =>
  new ProviderArchiveRegistry([
    createAntigravityArchiveAdapter({ env }),
    createClaudeArchiveAdapter(),
    createCodexArchiveAdapter({
      codexHome: env.CODEX_HOME,
      codexPath: env.DISPATCH_CODEX_PATH,
    }),
  ]);

export const providerArchiveResource = Trails.resource<ProviderArchiveRegistry>(
  'provider.archive',
  {
    create: (context) =>
      Trails.Result.ok(createDefaultProviderArchiveRegistry(context.env)),
    // Tests run offline: the mock registers no adapter that spawns a process.
    mock: () => new ProviderArchiveRegistry(),
  }
);
