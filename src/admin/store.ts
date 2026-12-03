import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import { AuthorizationRepository } from './authorization.js';
import { migrateAdminDatabase } from './schema.js';
import type {
  AgentRegistration,
  AgentRegistrationInput,
  AuthorizationEvidence,
  AuthorizeAgentInput,
} from './types.js';
import { validateNativeSession } from './validation.js';

export class AdminStore {
  private readonly authorization: AuthorizationRepository;
  private readonly identity: IdentityStore;

  constructor(identity: IdentityStore) {
    this.identity = identity;
    this.authorization = new AuthorizationRepository(identity);
  }

  authorizeAgent(
    input: AuthorizeAgentInput
  ): Trails.Result<AuthorizationEvidence, IdentityStoreError> {
    return this.authorization.authorize(input);
  }

  getAuthorizationEvidence(
    canonicalConversationId: string,
    generation: number
  ): Trails.Result<AuthorizationEvidence, IdentityStoreError> {
    return this.authorization.get(canonicalConversationId, generation);
  }

  listAuthorizationEvidence(
    canonicalConversationId: string
  ): Trails.Result<AuthorizationEvidence[], IdentityStoreError> {
    return this.authorization.list(canonicalConversationId);
  }

  registerAgent(
    input: AgentRegistrationInput
  ): Trails.Result<AgentRegistration, IdentityStoreError> {
    const nativeSession = validateNativeSession(input.nativeSessionId);
    if (nativeSession.isErr()) {
      return nativeSession;
    }
    const registered = this.identity.registerConversation({
      ...(input.alias === undefined ? {} : { alias: input.alias }),
      nativeConversationId: input.nativeSessionId,
      profileKey: input.profileKey,
      provider: input.provider,
      stationId: input.stationId,
    });
    if (registered.isErr()) {
      return registered;
    }
    return Trails.Result.ok({
      authority: 'observe',
      canonicalConversationId: registered.value.conversation.id,
      created: registered.value.created,
      nativeSessionId: input.nativeSessionId,
      profileKey: input.profileKey.trim(),
      provider: input.provider,
      stationId: input.stationId,
    });
  }
}

export const createAdminStore = (
  identity: IdentityStore
): Trails.Result<AdminStore, IdentityStoreError> => {
  const migrated = migrateAdminDatabase(identity.databaseConnection());
  return migrated.isErr()
    ? migrated
    : Trails.Result.ok(new AdminStore(identity));
};

export const registerAgent = (
  identity: IdentityStore,
  input: AgentRegistrationInput
): Trails.Result<AgentRegistration, IdentityStoreError> => {
  const store = createAdminStore(identity);
  return store.isErr() ? store : store.value.registerAgent(input);
};

export const authorizeAgent = (
  identity: IdentityStore,
  input: AuthorizeAgentInput
): Trails.Result<AuthorizationEvidence, IdentityStoreError> => {
  const store = createAdminStore(identity);
  return store.isErr() ? store : store.value.authorizeAgent(input);
};
