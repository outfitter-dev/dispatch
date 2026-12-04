import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from './errors.js';
import { internalError, isUniqueConstraintError } from './errors.js';
import { normalizeAlias } from './ids.js';
import type { ConversationRow } from './records.js';
import { conversationFromRow } from './records.js';
import type {
  Conversation,
  IdentityStoreDependencies,
  Provider,
  ResolveConversationInput,
} from './types.js';

export interface NormalizedAlias {
  display: string;
  normalized: string;
}

const joinedConversationSelect =
  'SELECT c.id, c.station_id, c.provider, c.parent_id, c.created_at FROM conversations c';

const isProvider = (value: string): value is Provider =>
  value === 'antigravity' || value === 'claude' || value === 'codex';

const resolveOne = (
  rows: ConversationRow[]
): Trails.Result<Conversation, IdentityStoreError> => {
  if (rows.length === 0) {
    return Trails.Result.err(
      new Trails.NotFoundError('Conversation not found')
    );
  }
  if (rows.length > 1) {
    return Trails.Result.err(
      new Trails.AmbiguousError('Conversation reference is ambiguous')
    );
  }
  const [row] = rows;
  return row === undefined
    ? Trails.Result.err(new Trails.NotFoundError('Conversation not found'))
    : Trails.Result.ok(conversationFromRow(row));
};

const parseReference = (
  reference: string,
  requestedProvider: Provider | undefined
): Trails.Result<
  { alias: NormalizedAlias; provider: Provider | undefined },
  IdentityStoreError
> => {
  const raw = reference.trim().replace(/^@/, '');
  const separator = raw.indexOf('/');
  const qualifier = separator === -1 ? '' : raw.slice(0, separator);
  const qualifiedProvider = isProvider(qualifier) ? qualifier : undefined;
  if (
    requestedProvider !== undefined &&
    qualifiedProvider !== undefined &&
    requestedProvider !== qualifiedProvider
  ) {
    return Trails.Result.err(
      new Trails.ConflictError('Provider qualifier does not match request')
    );
  }
  const aliasInput =
    qualifiedProvider === undefined ? raw : raw.slice(separator + 1);
  const alias = normalizeAlias(aliasInput);
  if (alias.isErr()) {
    return alias;
  }
  return Trails.Result.ok({
    alias: alias.value,
    provider: requestedProvider ?? qualifiedProvider,
  });
};

export const prepareAlias = (
  alias: string | undefined
): Trails.Result<NormalizedAlias | null, IdentityStoreError> =>
  alias === undefined ? Trails.Result.ok(null) : normalizeAlias(alias);

export class AliasRepository {
  private readonly database: Database;
  private readonly dependencies: IdentityStoreDependencies;

  constructor(database: Database, dependencies: IdentityStoreDependencies) {
    this.database = database;
    this.dependencies = dependencies;
  }

  assign(
    conversation: Conversation,
    alias: NormalizedAlias | null
  ): Trails.Result<void, IdentityStoreError> {
    if (alias === null) {
      return Trails.Result.ok();
    }
    const existing = this.findOwner(
      conversation.stationId,
      conversation.provider,
      alias.normalized
    );
    if (existing === conversation.id) {
      return Trails.Result.ok();
    }
    if (existing !== null) {
      return Trails.Result.err(
        new Trails.AlreadyExistsError('Conversation alias is already assigned')
      );
    }
    this.database.run(
      'INSERT INTO aliases(station_id, provider, alias_norm, alias_display, conversation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [
        conversation.stationId,
        conversation.provider,
        alias.normalized,
        alias.display,
        conversation.id,
        this.dependencies.clock(),
      ]
    );
    return Trails.Result.ok();
  }

  assignInput(
    conversation: Conversation,
    aliasInput: string
  ): Trails.Result<void, IdentityStoreError> {
    const alias = normalizeAlias(aliasInput);
    if (alias.isErr()) {
      return alias;
    }
    try {
      return this.assign(conversation, alias.value);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return Trails.Result.err(
          new Trails.AlreadyExistsError(
            'Conversation alias is already assigned'
          )
        );
      }
      return Trails.Result.err(internalError('Could not assign alias', error));
    }
  }

  resolve(
    input: ResolveConversationInput
  ): Trails.Result<Conversation, IdentityStoreError> {
    const parsed = parseReference(input.reference, input.provider);
    if (parsed.isErr()) {
      return parsed;
    }
    try {
      const rows = this.rows(
        input.stationId,
        parsed.value.alias.normalized,
        parsed.value.provider
      );
      return resolveOne(rows);
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not resolve conversation alias', error)
      );
    }
  }

  ownerExists(
    stationId: string,
    provider: Provider,
    alias: NormalizedAlias | null
  ): boolean {
    return (
      alias !== null &&
      this.findOwner(stationId, provider, alias.normalized) !== null
    );
  }

  private rows(
    stationId: string,
    alias: string,
    provider: Provider | undefined
  ): ConversationRow[] {
    return provider === undefined
      ? this.database
          .query<ConversationRow, [string, string]>(
            `${joinedConversationSelect}
             JOIN aliases a ON c.id = a.conversation_id
             WHERE a.station_id = ? AND a.alias_norm = ? ORDER BY c.provider`
          )
          .all(stationId, alias)
      : this.database
          .query<ConversationRow, [string, Provider, string]>(
            `${joinedConversationSelect}
             JOIN aliases a ON c.id = a.conversation_id
             WHERE a.station_id = ? AND a.provider = ? AND a.alias_norm = ?`
          )
          .all(stationId, provider, alias);
  }

  private findOwner(
    stationId: string,
    provider: Provider,
    alias: string
  ): string | null {
    const row = this.database
      .query<{ conversation_id: string }, [string, Provider, string]>(
        'SELECT conversation_id FROM aliases WHERE station_id = ? AND provider = ? AND alias_norm = ?'
      )
      .get(stationId, provider, alias);
    return row?.conversation_id ?? null;
  }
}
