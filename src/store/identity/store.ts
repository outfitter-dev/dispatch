import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { AliasAddresses } from './aliases.js';
import { ConversationArchiveRepository } from './archive.js';
import { RuntimeBindingRepository } from './bindings.js';
import { ProviderSyncRepository } from './provider-sync.js';
import { ConversationRepository } from './conversations.js';
import { resolveLocalHostId } from './local-host.js';
import type { LocalHostEnv } from './local-host.js';
import {
  defaultIdentityStoreDependencies,
  openIdentityDatabase,
  pingIdentityDatabase,
} from './database.js';
import type { IdentityStoreError } from './errors.js';
import type {
  Conversation,
  ConversationArchive,
  IdentityStoreDependencies,
  ProviderArchiveOutcome,
  ProviderArchiveState,
  ProviderSyncClaim,
  RegisterConversationInput,
  ResolveConversationInput,
  RuntimeBinding,
  RuntimeBindingInput,
  Host,
} from './types.js';

export type { IdentityStoreError } from './errors.js';

export class IdentityStore {
  private readonly archives: ConversationArchiveRepository;
  private readonly bindings: RuntimeBindingRepository;
  private readonly conversations: ConversationRepository;
  private readonly database: Database;
  private readonly providerSyncs: ProviderSyncRepository;

  constructor(database: Database, dependencies: IdentityStoreDependencies) {
    this.database = database;
    this.conversations = new ConversationRepository(database, dependencies);
    this.archives = new ConversationArchiveRepository(database, dependencies);
    this.providerSyncs = new ProviderSyncRepository(
      database,
      dependencies,
      this.archives
    );
    this.bindings = new RuntimeBindingRepository(
      database,
      dependencies,
      this.conversations
    );
  }

  close(): void {
    this.database.close();
  }

  health(): Trails.Result<{ status: 'healthy' }, Trails.InternalError> {
    return pingIdentityDatabase(this.database);
  }

  /**
   * Internal consumers such as the event and inbox stores use this exact
   * handle so cross-domain writes can share one SQLite transaction.
   */
  databaseConnection(): Database {
    return this.database;
  }

  /** The host this process runs on, from configuration or the only host. */
  localHostId(env: LocalHostEnv, explicitHostId?: string): string | null {
    return resolveLocalHostId(this.database, env, explicitHostId);
  }

  hasHost(id: string): boolean {
    return this.conversations.hasHost(id);
  }

  ensureHost(input: {
    id?: string;
    name: string;
  }): Trails.Result<Host, IdentityStoreError> {
    return this.conversations.ensureHost(input);
  }

  registerConversation(
    input: RegisterConversationInput,
    reservedId?: string
  ): Trails.Result<
    { conversation: Conversation; created: boolean },
    IdentityStoreError
  > {
    return this.conversations.registerConversation(input, reservedId);
  }

  /**
   * Fork creation requires an unused native key. After an uncertain response,
   * reconcile that key with registerConversation before minting another fork.
   */
  forkConversation(
    input: RegisterConversationInput & { parentId: string }
  ): Trails.Result<Conversation, IdentityStoreError> {
    return this.conversations.forkConversation(input);
  }

  assignAlias(input: {
    alias: string;
    conversationId: string;
  }): Trails.Result<void, IdentityStoreError> {
    return this.conversations.assignAlias(input);
  }

  /** Alias references that resolve to this conversation, newest first. */
  addresses(conversationId: string, limit: number): AliasAddresses {
    return this.conversations.addresses(conversationId, limit);
  }

  hostName(id: string): string | null {
    return this.conversations.hostName(id);
  }

  resolveConversation(
    input: ResolveConversationInput
  ): Trails.Result<Conversation, IdentityStoreError> {
    return this.conversations.resolveConversation(input);
  }

  getConversation(id: string): Trails.Result<Conversation, IdentityStoreError> {
    return this.conversations.getConversation(id);
  }

  listConversations(): Trails.Result<Conversation[], IdentityStoreError> {
    return this.conversations.listConversations();
  }

  getConversationArchive(
    conversationId: string
  ): Trails.Result<ConversationArchive, IdentityStoreError> {
    return this.archives.getArchive(conversationId);
  }

  /** Archived conversations stay readable but refuse new messages. */
  isConversationArchived(conversationId: string): boolean {
    return this.archives.isArchived(conversationId);
  }

  conversationNativeKeys(
    conversationId: string
  ): { nativeConversationId: string; profileKey: string }[] {
    return this.archives.nativeKeys(conversationId);
  }

  /** Archived conversations on a host whose provider sync is unsettled. */
  unsettledProviderArchives(hostId: string): string[] {
    return this.archives.unsettledProviderArchives(hostId);
  }

  hasLoadingEnrollment(conversationId: string): boolean {
    return this.archives.hasLoadingEnrollment(conversationId);
  }

  archiveConversation(input: {
    conversationId: string;
    reason?: string;
  }): Trails.Result<
    { archive: ConversationArchive; changed: boolean },
    IdentityStoreError
  > {
    return this.archives.archive(input);
  }

  describeProviderOutcome(
    outcome: ProviderArchiveOutcome
  ): ProviderArchiveState {
    return this.archives.describeProviderOutcome(outcome);
  }

  unarchiveConversation(
    conversationId: string
  ): Trails.Result<
    { archive: ConversationArchive; changed: boolean },
    IdentityStoreError
  > {
    return this.archives.unarchive(conversationId);
  }

  recordProviderArchiveSync(input: {
    conversationId: string;
    outcome: ProviderArchiveOutcome;
  }): Trails.Result<ConversationArchive, IdentityStoreError> {
    return this.archives.recordProviderArchiveSync(input);
  }

  /** See `ProviderSyncRepository.begin`. */
  beginProviderSync(
    input: Parameters<ProviderSyncRepository['begin']>[0]
  ): Trails.Result<ProviderSyncClaim | null, IdentityStoreError> {
    return this.providerSyncs.begin(input);
  }

  /** See `ProviderSyncRepository.finish`. */
  finishProviderSync(
    input: Parameters<ProviderSyncRepository['finish']>[0]
  ): Trails.Result<ProviderSyncClaim | null, IdentityStoreError> {
    return this.providerSyncs.finish(input);
  }

  bindRuntime(
    input: RuntimeBindingInput
  ): Trails.Result<RuntimeBinding, IdentityStoreError> {
    return this.bindings.bindRuntime(input);
  }

  currentBinding(
    conversationId: string
  ): Trails.Result<RuntimeBinding | null, IdentityStoreError> {
    // This is the latest persisted routing association, not proof that its
    // process is currently live. Callers must revalidate runtime evidence.
    return this.bindings.currentBinding(conversationId);
  }

  listBindings(
    conversationId: string
  ): Trails.Result<RuntimeBinding[], IdentityStoreError> {
    return this.bindings.listBindings(conversationId);
  }
}

export const openIdentityStore = (
  path: string,
  dependencies: IdentityStoreDependencies = defaultIdentityStoreDependencies
): Trails.Result<IdentityStore, Trails.InternalError> => {
  const opened = openIdentityDatabase(path);
  return opened.isErr()
    ? opened
    : Trails.Result.ok(new IdentityStore(opened.value, dependencies));
};
