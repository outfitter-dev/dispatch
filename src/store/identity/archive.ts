import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from './errors.js';
import { internalError } from './errors.js';
import { transactionResult } from './transaction.js';
import type {
  ConversationArchive,
  IdentityStoreDependencies,
  ProviderArchiveOutcome,
  ProviderArchiveState,
  ProviderArchiveStatus,
} from './types.js';

/** Longest operator-supplied archive reason the store keeps. */
export const maxArchiveReasonLength = 256;
/** Longest provider archive error the store keeps after sanitizing. */
export const maxProviderArchiveErrorLength = 512;

interface ArchiveRow {
  archive_reason: string | null;
  archived_at: string | null;
  provider_archive_error: string | null;
  provider_archive_status: ProviderArchiveStatus | null;
  provider_archive_synced_at: string | null;
}

const archiveSelect =
  'SELECT archived_at, archive_reason, provider_archive_status, provider_archive_synced_at, provider_archive_error FROM conversations WHERE id = ?';

const credentialPattern =
  /\b(?:bearer\s+[\w.~+/=-]+|(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?\S+|sk-[\w-]{8,}|gh[pousr]_[\w]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/giu;

/**
 * Provider errors are stored and shown to operators. Strip anything shaped
 * like a credential, collapse whitespace, and bound the length.
 */
export const sanitizeProviderArchiveError = (message: string): string => {
  const cleaned = message
    .replace(credentialPattern, '[redacted]')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  const bounded =
    cleaned.length > maxProviderArchiveErrorLength
      ? `${cleaned.slice(0, maxProviderArchiveErrorLength - 1)}…`
      : cleaned;
  return bounded.length === 0 ? 'Provider archive failed' : bounded;
};

const archiveFromRow = (row: ArchiveRow): ConversationArchive => ({
  archiveReason: row.archive_reason,
  archivedAt: row.archived_at,
  providerArchive:
    row.provider_archive_status === null
      ? null
      : {
          error: row.provider_archive_error,
          status: row.provider_archive_status,
          syncedAt: row.provider_archive_synced_at,
        },
});

const outcomeDetail = (outcome: ProviderArchiveOutcome): string | null => {
  switch (outcome.status) {
    case 'synced': {
      return null;
    }
    case 'failed': {
      return sanitizeProviderArchiveError(outcome.error);
    }
    default: {
      return sanitizeProviderArchiveError(outcome.reason);
    }
  }
};

export class ConversationArchiveRepository {
  private readonly database: Database;
  private readonly dependencies: IdentityStoreDependencies;

  constructor(database: Database, dependencies: IdentityStoreDependencies) {
    this.database = database;
    this.dependencies = dependencies;
  }

  getArchive(
    conversationId: string
  ): Trails.Result<ConversationArchive, IdentityStoreError> {
    try {
      const row = this.row(conversationId);
      return row === null
        ? Trails.Result.err(new Trails.NotFoundError('Agent not found'))
        : Trails.Result.ok(archiveFromRow(row));
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not read archive state', error)
      );
    }
  }

  /**
   * Marks a conversation archived. Re-archiving keeps the original timestamp
   * and reason and reports `changed: false`.
   */
  archive(input: {
    conversationId: string;
    reason?: string;
  }): Trails.Result<
    { archive: ConversationArchive; changed: boolean },
    IdentityStoreError
  > {
    const reason = input.reason?.trim() ?? '';
    if (reason.length > maxArchiveReasonLength) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Archive reason must be at most ${maxArchiveReasonLength} characters`
        )
      );
    }
    try {
      return transactionResult(this.database, () => {
        const row = this.row(input.conversationId);
        if (row === null) {
          return Trails.Result.err(new Trails.NotFoundError('Agent not found'));
        }
        if (row.archived_at !== null) {
          return Trails.Result.ok({
            archive: archiveFromRow(row),
            changed: false,
          });
        }
        this.database.run(
          'UPDATE conversations SET archived_at = ?, archive_reason = ?, provider_archive_status = NULL, provider_archive_synced_at = NULL, provider_archive_error = NULL WHERE id = ?',
          [
            this.dependencies.clock(),
            reason.length === 0 ? null : reason,
            input.conversationId,
          ]
        );
        return this.current(input.conversationId, true);
      });
    } catch (error) {
      return Trails.Result.err(internalError('Could not archive agent', error));
    }
  }

  /** Clears archive state. Unarchiving an active conversation is a no-op. */
  unarchive(
    conversationId: string
  ): Trails.Result<
    { archive: ConversationArchive; changed: boolean },
    IdentityStoreError
  > {
    try {
      return transactionResult(this.database, () => {
        const row = this.row(conversationId);
        if (row === null) {
          return Trails.Result.err(new Trails.NotFoundError('Agent not found'));
        }
        if (row.archived_at === null) {
          return Trails.Result.ok({
            archive: archiveFromRow(row),
            changed: false,
          });
        }
        this.database.run(
          'UPDATE conversations SET archived_at = NULL, archive_reason = NULL, provider_archive_status = NULL, provider_archive_synced_at = NULL, provider_archive_error = NULL WHERE id = ?',
          [conversationId]
        );
        return this.current(conversationId, true);
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not unarchive agent', error)
      );
    }
  }

  /**
   * Describes a provider outcome the way stored archive state reads, without
   * storing it. Unarchive reports native restores this way, because an
   * active conversation keeps no provider archive state.
   */
  describeProviderOutcome(
    outcome: ProviderArchiveOutcome
  ): ProviderArchiveState {
    return {
      error: outcomeDetail(outcome),
      status: outcome.status,
      syncedAt: outcome.status === 'synced' ? this.dependencies.clock() : null,
    };
  }

  /** Records the provider adapter outcome for an archived conversation. */
  recordProviderArchiveSync(input: {
    conversationId: string;
    outcome: ProviderArchiveOutcome;
  }): Trails.Result<ConversationArchive, IdentityStoreError> {
    try {
      return transactionResult(this.database, () => {
        const row = this.row(input.conversationId);
        if (row === null) {
          return Trails.Result.err(new Trails.NotFoundError('Agent not found'));
        }
        if (row.archived_at === null) {
          return Trails.Result.err(
            new Trails.ConflictError('Agent is not archived')
          );
        }
        const syncedAt =
          input.outcome.status === 'synced' ? this.dependencies.clock() : null;
        this.database.run(
          'UPDATE conversations SET provider_archive_status = ?, provider_archive_synced_at = ?, provider_archive_error = ? WHERE id = ?',
          [
            input.outcome.status,
            syncedAt,
            outcomeDetail(input.outcome),
            input.conversationId,
          ]
        );
        return this.current(input.conversationId, true).map(
          (value) => value.archive
        );
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not record provider archive state', error)
      );
    }
  }

  /**
   * Archived conversations on one host whose provider sync is still `pending`
   * or `failed`, oldest archive first. `synced` and `unsupported` are settled.
   */
  unsettledProviderArchives(hostId: string): string[] {
    return this.database
      .query<{ id: string }, [string]>(
        `SELECT id FROM conversations
         WHERE host_id = ? AND archived_at IS NOT NULL
           AND provider_archive_status IN ('pending', 'failed')
         ORDER BY archived_at ASC, id ASC`
      )
      .all(hostId)
      .map((row) => row.id);
  }

  /** Native identities a provider adapter needs to find its own history. */
  nativeKeys(
    conversationId: string
  ): { nativeConversationId: string; profileKey: string }[] {
    return this.database
      .query<{ nativeConversationId: string; profileKey: string }, [string]>(
        `SELECT native_conversation_id AS nativeConversationId, profile_key AS profileKey
         FROM native_keys WHERE conversation_id = ?
         ORDER BY profile_key, native_conversation_id`
      )
      .all(conversationId);
  }

  /** True while an Antigravity enrollment is mid-load for this conversation. */
  hasLoadingEnrollment(conversationId: string): boolean {
    const table = this.database
      .query<{ present: number }, []>(
        "SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'antigravity_enrollments'"
      )
      .get();
    return (
      table !== null &&
      this.database
        .query<{ present: number }, [string]>(
          "SELECT 1 AS present FROM antigravity_enrollments WHERE id = ? AND state = 'loading'"
        )
        .get(conversationId) !== null
    );
  }

  isArchived(conversationId: string): boolean {
    return (
      this.database
        .query<{ present: number }, [string]>(
          'SELECT 1 AS present FROM conversations WHERE id = ? AND archived_at IS NOT NULL'
        )
        .get(conversationId) !== null
    );
  }

  private row(conversationId: string): ArchiveRow | null {
    return this.database
      .query<ArchiveRow, [string]>(archiveSelect)
      .get(conversationId);
  }

  private current(
    conversationId: string,
    changed: boolean
  ): Trails.Result<
    { archive: ConversationArchive; changed: boolean },
    IdentityStoreError
  > {
    const row = this.row(conversationId);
    return row === null
      ? Trails.Result.err(new Trails.NotFoundError('Agent not found'))
      : Trails.Result.ok({ archive: archiveFromRow(row), changed });
  }
}
