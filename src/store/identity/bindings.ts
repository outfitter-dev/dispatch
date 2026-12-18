import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from './errors.js';
import type { IdentityStoreError } from './errors.js';
import {
  managedLaunchReservation,
  pendingLaunchAllowsBinding,
} from './launch-reservation.js';
import {
  bindingFromRow,
  bindingsEqual,
  desiredBinding,
  nativeKeyFromBindingInput,
} from './records.js';
import type { BindingRow } from './records.js';
import type {
  IdentityStoreDependencies,
  RuntimeBinding,
  RuntimeBindingInput,
} from './types.js';
import { transactionResult } from './transaction.js';
import type { ConversationArchiveRepository } from './archive.js';
import type { ConversationRepository } from './conversations.js';

const bindingSelect = `SELECT
  conversation_id, generation, host_id, provider, profile_key,
  native_conversation_id, rex_server, rex_instance_id, rex_session_id,
  rex_block_id, process_pid, authority, bound_at, ended_at
  FROM runtime_bindings`;

const isIdenticalReplay = (
  input: RuntimeBindingInput,
  currentGeneration: number
): boolean =>
  input.renewGeneration !== true &&
  (input.expectedGeneration === currentGeneration ||
    input.expectedGeneration + 1 === currentGeneration);

const validateBindingInput = (
  input: RuntimeBindingInput
): Trails.Result<void, Trails.ValidationError> => {
  if (
    !Number.isSafeInteger(input.expectedGeneration) ||
    input.expectedGeneration < 0
  ) {
    return Trails.Result.err(
      new Trails.ValidationError('Expected generation must be non-negative')
    );
  }
  if (
    input.processPid !== undefined &&
    (!Number.isSafeInteger(input.processPid) || input.processPid <= 0)
  ) {
    return Trails.Result.err(new Trails.ValidationError('Invalid process PID'));
  }
  return Trails.Result.ok();
};

export class RuntimeBindingRepository {
  private readonly archives: ConversationArchiveRepository;
  private readonly conversations: ConversationRepository;
  private readonly database: Database;
  private readonly dependencies: IdentityStoreDependencies;

  constructor(
    database: Database,
    dependencies: IdentityStoreDependencies,
    conversations: ConversationRepository,
    archives: ConversationArchiveRepository
  ) {
    this.archives = archives;
    this.conversations = conversations;
    this.database = database;
    this.dependencies = dependencies;
  }

  bindRuntime(
    input: RuntimeBindingInput
  ): Trails.Result<RuntimeBinding, IdentityStoreError> {
    try {
      return transactionResult(this.database, () =>
        this.bindInTransaction(input)
      );
    } catch (error) {
      return Trails.Result.err(internalError('Could not bind runtime', error));
    }
  }

  currentBinding(
    conversationId: string
  ): Trails.Result<RuntimeBinding | null, IdentityStoreError> {
    try {
      const row = this.currentBindingRow(conversationId);
      return Trails.Result.ok(row === null ? null : bindingFromRow(row));
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not get current binding', error)
      );
    }
  }

  listBindings(
    conversationId: string
  ): Trails.Result<RuntimeBinding[], IdentityStoreError> {
    try {
      const rows = this.database
        .query<BindingRow, [string]>(
          `${bindingSelect} WHERE conversation_id = ? ORDER BY generation`
        )
        .all(conversationId);
      return Trails.Result.ok(rows.map(bindingFromRow));
    } catch (error) {
      return Trails.Result.err(internalError('Could not list bindings', error));
    }
  }

  private bindInTransaction(
    input: RuntimeBindingInput
  ): Trails.Result<RuntimeBinding, IdentityStoreError> {
    const validated = validateBindingInput(input);
    if (validated.isErr()) {
      return validated;
    }
    const conversation = this.conversations.getConversation(
      input.conversationId
    );
    if (conversation.isErr()) {
      return conversation;
    }
    if (this.archives.isArchived(input.conversationId)) {
      return Trails.Result.err(
        new Trails.ConflictError('Agent is archived; unarchive it first')
      );
    }
    const nativeKey = nativeKeyFromBindingInput(input);
    if (
      nativeKey.profileKey.trim().length === 0 ||
      nativeKey.nativeConversationId.trim().length === 0
    ) {
      return Trails.Result.err(
        new Trails.ValidationError('Runtime native key is incomplete')
      );
    }
    const nativeConversation = this.conversations.findByNativeKey(nativeKey);
    if (nativeConversation?.id !== input.conversationId) {
      return Trails.Result.err(
        new Trails.ConflictError(
          'Native conversation does not match logical identity'
        )
      );
    }
    if (
      !pendingLaunchAllowsBinding(
        this.database,
        input.conversationId,
        nativeKey.hostId,
        input.expectedGeneration,
        input[managedLaunchReservation]
      )
    ) {
      return Trails.Result.err(
        new Trails.ConflictError(
          'A managed launch reserved this conversation generation'
        )
      );
    }
    const current = this.currentBindingRow(input.conversationId);
    const currentGeneration = current?.generation ?? 0;
    const desired = desiredBinding(input, currentGeneration || 1);
    if (
      current !== null &&
      bindingsEqual(current, desired) &&
      isIdenticalReplay(input, currentGeneration)
    ) {
      return Trails.Result.ok(bindingFromRow(current));
    }
    if (input.expectedGeneration !== currentGeneration) {
      return Trails.Result.err(
        new Trails.ConflictError('Stale binding generation')
      );
    }
    const now = this.dependencies.clock();
    if (current !== null) {
      this.database.run(
        'UPDATE runtime_bindings SET is_current = 0, ended_at = ? WHERE conversation_id = ? AND generation = ?',
        [now, input.conversationId, current.generation]
      );
    }
    const binding: RuntimeBinding = {
      ...desired,
      boundAt: now,
      generation: currentGeneration + 1,
    };
    this.insertBinding(binding);
    return Trails.Result.ok(binding);
  }

  private currentBindingRow(conversationId: string): BindingRow | null {
    return this.database
      .query<BindingRow, [string]>(
        `${bindingSelect} WHERE conversation_id = ? AND is_current = 1`
      )
      .get(conversationId);
  }

  private insertBinding(binding: RuntimeBinding): void {
    this.database.run(
      `INSERT INTO runtime_bindings(
        conversation_id, generation, host_id, provider, profile_key,
        native_conversation_id, rex_server, rex_instance_id, rex_session_id,
        rex_block_id, process_pid, authority, bound_at, ended_at, is_current
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        binding.conversationId,
        binding.generation,
        binding.hostId,
        binding.provider,
        binding.profileKey,
        binding.nativeConversationId,
        binding.rexServer,
        binding.rexInstanceId,
        binding.rexSessionId,
        binding.rexBlockId,
        binding.processPid,
        binding.authority,
        binding.boundAt,
        binding.endedAt,
      ]
    );
  }
}
