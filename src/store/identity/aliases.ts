import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from './errors.js';
import { internalError, isUniqueConstraintError } from './errors.js';
import { normalizeAlias } from './ids.js';
import type { ConversationRow } from './records.js';
import { conversationFromRow } from './records.js';
import {
  anyProviderSql,
  formatAliasAddress,
  parseAliasReference,
} from './references.js';
import type { NormalizedAlias } from './references.js';
import type {
  Conversation,
  IdentityStoreDependencies,
  Provider,
  ResolveConversationInput,
} from './types.js';

interface AliasAddressRow {
  alias_display: string;
  host_name: string;
  provider: Provider;
  shared: number;
}

export type AliasAddresses = readonly Readonly<{
  address: string;
  alias: string;
}>[];

const joinedConversationSelect =
  'SELECT c.id, c.host_id, c.provider, c.parent_id, c.created_at FROM conversations c';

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
      new Trails.AmbiguousError(
        'Conversation reference is ambiguous; name the host and provider, as in <host>/<provider>/<alias>'
      )
    );
  }
  const [row] = rows;
  return row === undefined
    ? Trails.Result.err(new Trails.NotFoundError('Conversation not found'))
    : Trails.Result.ok(conversationFromRow(row));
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
      conversation.hostId,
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
      'INSERT INTO aliases(host_id, provider, alias_norm, alias_display, conversation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [
        conversation.hostId,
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
    const parsed = parseAliasReference(input.reference, input.provider);
    if (parsed.isErr()) {
      return parsed;
    }
    const { alias, hostName, provider } = parsed.value;
    try {
      const hostId =
        hostName === undefined ? input.hostId : this.hostIdOf(hostName);
      return hostId === null
        ? Trails.Result.err(
            new Trails.NotFoundError('No registered host has that name')
          )
        : resolveOne(this.rows(hostId, alias.normalized, provider));
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not resolve conversation alias', error)
      );
    }
  }

  /** The references an operator can use for a conversation, newest first. */
  addresses(conversationId: string, limit: number): AliasAddresses {
    const rows = this.database
      .query<AliasAddressRow, [string, number]>(
        `SELECT a.alias_display, a.provider, h.name AS host_name,
           EXISTS (
             SELECT 1 FROM aliases other
             WHERE other.host_id = a.host_id AND other.alias_norm = a.alias_norm
               AND other.provider IN (${anyProviderSql})
               AND other.provider <> a.provider
           ) AS shared
         FROM aliases a JOIN hosts h ON h.id = a.host_id
         WHERE a.conversation_id = ?
         ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`
      )
      .all(conversationId, limit);
    return rows.map((row) => ({
      address: formatAliasAddress({
        alias: row.alias_display,
        hostName: row.host_name,
        provider: row.provider,
        sharedAcrossProviders: row.shared === 1,
      }),
      alias: row.alias_display,
    }));
  }

  ownerExists(
    hostId: string,
    provider: Provider,
    alias: NormalizedAlias | null
  ): boolean {
    return (
      alias !== null &&
      this.findOwner(hostId, provider, alias.normalized) !== null
    );
  }

  private hostIdOf(name: string): string | null {
    return (
      this.database
        .query<{ id: string }, [string]>(
          'SELECT id FROM hosts WHERE name_norm = ?'
        )
        .get(name)?.id ?? null
    );
  }

  /** Without a host, looks at every host, so a shared alias is ambiguous. */
  private rows(
    hostId: string | undefined,
    alias: string,
    provider: Provider | undefined
  ): ConversationRow[] {
    return this.database
      .query<
        ConversationRow,
        { alias: string; host: string | null; provider: Provider | null }
      >(
        `${joinedConversationSelect}
         JOIN aliases a ON c.id = a.conversation_id
         WHERE a.alias_norm = $alias
           AND a.host_id IN (SELECT id FROM hosts WHERE id = ifnull($host, id))
           AND a.provider IN (${anyProviderSql})
           AND a.provider = ifnull($provider, a.provider)
         ORDER BY c.host_id, c.provider`
      )
      .all({ alias, host: hostId ?? null, provider: provider ?? null });
  }

  private findOwner(
    hostId: string,
    provider: Provider,
    alias: string
  ): string | null {
    const row = this.database
      .query<{ conversation_id: string }, [string, Provider, string]>(
        'SELECT conversation_id FROM aliases WHERE host_id = ? AND provider = ? AND alias_norm = ?'
      )
      .get(hostId, provider, alias);
    return row?.conversation_id ?? null;
  }
}
