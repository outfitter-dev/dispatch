import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { AliasAddresses } from './aliases.js';
import { AliasRepository, prepareAlias } from './aliases.js';
import type { IdentityStoreError } from './errors.js';
import { internalError, isUniqueConstraintError } from './errors.js';
import { validateIdentityId } from './ids.js';
import type { ConversationRow } from './records.js';
import { conversationFromRow, nativeKeyValues } from './records.js';
import type { NormalizedAlias } from './references.js';
import { HostRepository } from './hosts.js';
import { transactionResult } from './transaction.js';
import type {
  Conversation,
  IdentityStoreDependencies,
  NativeKey,
  Provider,
  RegisterConversationInput,
  ResolveConversationInput,
  Host,
} from './types.js';

interface Registration {
  conversation: Conversation;
  created: boolean;
}

const conversationSelect =
  'SELECT id, host_id, provider, parent_id, created_at FROM conversations';
const joinedConversationSelect =
  'SELECT c.id, c.host_id, c.provider, c.parent_id, c.created_at FROM conversations c';

const validateNativeKey = (
  input: NativeKey
): Trails.Result<void, Trails.ValidationError> => {
  const nativeIdLength = input.nativeConversationId.trim().length;
  const profileLength = input.profileKey.trim().length;
  if (nativeIdLength === 0 || nativeIdLength > 256) {
    return Trails.Result.err(
      new Trails.ValidationError('Native conversation ID is required')
    );
  }
  if (profileLength === 0 || profileLength > 128) {
    return Trails.Result.err(new Trails.ValidationError('Invalid profile key'));
  }
  return Trails.Result.ok();
};

export class ConversationRepository {
  private readonly aliases: AliasRepository;
  private readonly database: Database;
  private readonly dependencies: IdentityStoreDependencies;
  private readonly hosts: HostRepository;

  constructor(database: Database, dependencies: IdentityStoreDependencies) {
    this.database = database;
    this.dependencies = dependencies;
    this.aliases = new AliasRepository(database, dependencies);
    this.hosts = new HostRepository(database, dependencies);
  }

  hasHost(id: string): boolean {
    return this.hosts.exists(id);
  }

  ensureHost(input: {
    id?: string;
    name: string;
  }): Trails.Result<Host, IdentityStoreError> {
    return this.hosts.ensure(input);
  }

  registerConversation(
    input: RegisterConversationInput,
    reservedId?: string
  ): Trails.Result<Registration, IdentityStoreError> {
    const nativeKeyValidation = validateNativeKey(input);
    if (nativeKeyValidation.isErr()) {
      return nativeKeyValidation;
    }
    const alias = prepareAlias(input.alias);
    if (alias.isErr()) {
      return alias;
    }
    try {
      return transactionResult(this.database, () =>
        this.registerInTransaction(input, alias.value, reservedId)
      );
    } catch (error) {
      if (reservedId === undefined && isUniqueConstraintError(error)) {
        return this.recoverRegistrationRace(input, alias.value);
      }
      return Trails.Result.err(
        internalError('Could not register conversation', error)
      );
    }
  }

  forkConversation(
    input: RegisterConversationInput & { parentId: string }
  ): Trails.Result<Conversation, IdentityStoreError> {
    const nativeKeyValidation = validateNativeKey(input);
    if (nativeKeyValidation.isErr()) {
      return nativeKeyValidation;
    }
    const alias = prepareAlias(input.alias);
    if (alias.isErr()) {
      return alias;
    }
    const preparedInput = {
      ...input,
      nativeConversationId: input.nativeConversationId.trim(),
      profileKey: input.profileKey.trim(),
    };
    try {
      return transactionResult(this.database, () => {
        if (this.findByNativeKey(preparedInput) !== null) {
          return Trails.Result.err(
            new Trails.ConflictError('Fork requires a new native conversation')
          );
        }
        const registered = this.registerInTransaction(
          preparedInput,
          alias.value
        );
        if (registered.isErr()) {
          return registered;
        }
        return registered.value.created
          ? Trails.Result.ok(registered.value.conversation)
          : Trails.Result.err(
              new Trails.ConflictError(
                'Fork requires a new native conversation'
              )
            );
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return Trails.Result.err(
          this.findByNativeKey(preparedInput) === null
            ? new Trails.AlreadyExistsError('Identity already exists')
            : new Trails.ConflictError(
                'Fork requires a new native conversation'
              )
        );
      }
      return Trails.Result.err(
        internalError('Could not fork conversation', error)
      );
    }
  }

  assignAlias(input: {
    alias: string;
    conversationId: string;
  }): Trails.Result<void, IdentityStoreError> {
    const conversation = this.getConversation(input.conversationId);
    return conversation.isErr()
      ? conversation
      : this.aliases.assignInput(conversation.value, input.alias);
  }

  addresses(conversationId: string, limit: number): AliasAddresses {
    return this.aliases.addresses(conversationId, limit);
  }

  hostName(id: string): string | null {
    return this.hosts.nameOf(id);
  }

  resolveConversation(
    input: ResolveConversationInput
  ): Trails.Result<Conversation, IdentityStoreError> {
    const reference = input.reference.trim();
    if (!reference.startsWith('rs_') || reference.includes('/')) {
      return this.aliases.resolve(input);
    }
    const payloadLength = reference.length - 3;
    if (
      payloadLength < 12 ||
      payloadLength > 26 ||
      !/^rs_[0-9a-hjkmnp-tv-z]+$/.test(reference)
    ) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'Conversation prefix must contain 12-26 characters'
        )
      );
    }
    try {
      const rows = this.database
        .query<ConversationRow, [string]>(
          `${conversationSelect} WHERE id LIKE ? ORDER BY id`
        )
        .all(`${reference}%`);
      if (rows.length > 1) {
        return Trails.Result.err(
          new Trails.AmbiguousError('Conversation reference is ambiguous')
        );
      }
      const [row] = rows;
      return row === undefined
        ? Trails.Result.err(new Trails.NotFoundError('Conversation not found'))
        : Trails.Result.ok(conversationFromRow(row));
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not resolve conversation', error)
      );
    }
  }

  getConversation(id: string): Trails.Result<Conversation, IdentityStoreError> {
    try {
      const row = this.getConversationRow(id);
      return row === null
        ? Trails.Result.err(new Trails.NotFoundError('Conversation not found'))
        : Trails.Result.ok(conversationFromRow(row));
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not get conversation', error)
      );
    }
  }

  listConversations(): Trails.Result<Conversation[], IdentityStoreError> {
    try {
      const rows = this.database
        .query<ConversationRow, []>(
          `${conversationSelect} ORDER BY created_at, id`
        )
        .all();
      return Trails.Result.ok(rows.map(conversationFromRow));
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not list conversations', error)
      );
    }
  }

  findByNativeKey(input: NativeKey): Conversation | null {
    const row = this.database
      .query<ConversationRow, [string, Provider, string, string]>(
        `${joinedConversationSelect}
         JOIN native_keys n ON c.id = n.conversation_id
         WHERE n.host_id = ? AND n.provider = ? AND n.profile_key = ?
           AND n.native_conversation_id = ?`
      )
      .get(...nativeKeyValues(input));
    return row === null ? null : conversationFromRow(row);
  }

  private registerInTransaction(
    input: RegisterConversationInput,
    alias: NormalizedAlias | null,
    reservedId?: string
  ): Trails.Result<Registration, IdentityStoreError> {
    const existing = this.findByNativeKey(input);
    if (existing !== null) {
      if (reservedId !== undefined && existing.id !== reservedId) {
        return Trails.Result.err(
          new Trails.ConflictError(
            'Native session belongs to a different enrollment'
          )
        );
      }
      if (
        input.parentId !== undefined &&
        input.parentId !== existing.parentId
      ) {
        return Trails.Result.err(
          new Trails.ConflictError('Native conversation has different lineage')
        );
      }
      const aliasResult = this.aliases.assign(existing, alias);
      return aliasResult.isErr()
        ? aliasResult
        : Trails.Result.ok({ conversation: existing, created: false });
    }
    const validation = this.validateNewConversation(input);
    if (validation.isErr()) {
      return validation;
    }
    if (this.aliases.ownerExists(input.hostId, input.provider, alias)) {
      return Trails.Result.err(
        new Trails.AlreadyExistsError('Conversation alias is already assigned')
      );
    }
    const id = reservedId ?? this.dependencies.idGenerator('rs');
    const valid = validateIdentityId(id, 'rs');
    if (valid.isErr()) {
      return valid;
    }
    const conversation: Conversation = {
      createdAt: this.dependencies.clock(),
      hostId: input.hostId,
      id,
      parentId: input.parentId ?? null,
      provider: input.provider,
    };
    this.insertConversation(conversation, input);
    const aliasResult = this.aliases.assign(conversation, alias);
    return aliasResult.isErr()
      ? aliasResult
      : Trails.Result.ok({ conversation, created: true });
  }

  private validateNewConversation(
    input: RegisterConversationInput
  ): Trails.Result<void, IdentityStoreError> {
    if (!this.hosts.exists(input.hostId)) {
      return Trails.Result.err(new Trails.NotFoundError('Host not found'));
    }
    if (input.parentId === undefined) {
      return Trails.Result.ok();
    }
    const parent = this.getConversationRow(input.parentId);
    if (parent === null) {
      return Trails.Result.err(
        new Trails.NotFoundError('Parent conversation not found')
      );
    }
    if (
      parent.host_id !== input.hostId ||
      parent.provider !== input.provider ||
      !this.parentHasProfile(input.parentId, input.profileKey)
    ) {
      return Trails.Result.err(
        new Trails.ConflictError(
          'Parent conversation provenance does not match'
        )
      );
    }
    return Trails.Result.ok();
  }

  private recoverRegistrationRace(
    input: RegisterConversationInput,
    alias: NormalizedAlias | null
  ): Trails.Result<Registration, IdentityStoreError> {
    try {
      const existing = this.findByNativeKey(input);
      if (existing === null) {
        return Trails.Result.err(
          new Trails.AlreadyExistsError('Identity already exists')
        );
      }
      if (
        input.parentId !== undefined &&
        input.parentId !== existing.parentId
      ) {
        return Trails.Result.err(
          new Trails.ConflictError('Native conversation has different lineage')
        );
      }
      const aliasResult = this.aliases.assign(existing, alias);
      return aliasResult.isErr()
        ? aliasResult
        : Trails.Result.ok({ conversation: existing, created: false });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not reconcile conversation registration', error)
      );
    }
  }

  private insertConversation(
    conversation: Conversation,
    input: NativeKey
  ): void {
    this.database.run(
      'INSERT INTO conversations(id, host_id, provider, parent_id, created_at) VALUES (?, ?, ?, ?, ?)',
      [
        conversation.id,
        conversation.hostId,
        conversation.provider,
        conversation.parentId,
        conversation.createdAt,
      ]
    );
    this.database.run(
      'INSERT INTO native_keys(host_id, provider, profile_key, native_conversation_id, conversation_id, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
      [...nativeKeyValues(input), conversation.id, conversation.createdAt]
    );
  }

  private getConversationRow(id: string): ConversationRow | null {
    return this.database
      .query<ConversationRow, [string]>(`${conversationSelect} WHERE id = ?`)
      .get(id);
  }

  private parentHasProfile(parentId: string, profileKey: string): boolean {
    return (
      this.database
        .query<{ present: number }, [string, string]>(
          'SELECT 1 AS present FROM native_keys WHERE conversation_id = ? AND profile_key = ? LIMIT 1'
        )
        .get(parentId, profileKey.trim()) !== null
    );
  }
}
