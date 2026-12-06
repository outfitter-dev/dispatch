import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { RuntimeBindingRepository } from './bindings.js';
import { ConversationRepository } from './conversations.js';
import {
  defaultIdentityStoreDependencies,
  openIdentityDatabase,
  pingIdentityDatabase,
} from './database.js';
import type { IdentityStoreError } from './errors.js';
import type {
  Conversation,
  IdentityStoreDependencies,
  RegisterConversationInput,
  ResolveConversationInput,
  RuntimeBinding,
  RuntimeBindingInput,
  Station,
} from './types.js';

export type { IdentityStoreError } from './errors.js';

export class IdentityStore {
  private readonly bindings: RuntimeBindingRepository;
  private readonly conversations: ConversationRepository;
  private readonly database: Database;

  constructor(database: Database, dependencies: IdentityStoreDependencies) {
    this.database = database;
    this.conversations = new ConversationRepository(database, dependencies);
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

  hasStation(id: string): boolean {
    return this.conversations.hasStation(id);
  }

  ensureStation(input: {
    id?: string;
    name: string;
  }): Trails.Result<Station, IdentityStoreError> {
    return this.conversations.ensureStation(input);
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
