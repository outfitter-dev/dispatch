import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { ConversationArchiveRepository } from './archive.js';
import type { IdentityStoreError } from './errors.js';
import { internalError } from './errors.js';
import { transactionResult } from './transaction.js';
import type {
  IdentityStoreDependencies,
  ProviderArchiveAction,
  ProviderArchiveOutcome,
  ProviderSyncClaim,
} from './types.js';

const unfinishedArchiveReason =
  'Provider sync has started and not finished; if this stays, archive again to re-sync';
const lateRestoreReason =
  'A provider restore finished after the agent was archived again; archive again to re-sync';

interface SyncRow {
  desired_action: ProviderArchiveAction;
  force: number;
  holder: string | null;
  lease_expires_at: string | null;
}

/**
 * Serializes provider archive calls per conversation across processes. One
 * caller at a time holds a lease and calls the provider. Any other caller
 * records what it wants and leaves; the holder reads that when its own call
 * returns, and keeps going until the provider matches the latest request.
 */
export class ProviderSyncRepository {
  private readonly archives: ConversationArchiveRepository;
  private readonly database: Database;
  private readonly dependencies: IdentityStoreDependencies;

  constructor(
    database: Database,
    dependencies: IdentityStoreDependencies,
    archives: ConversationArchiveRepository
  ) {
    this.database = database;
    this.dependencies = dependencies;
    this.archives = archives;
  }

  /**
   * Records the wanted provider state and claims the lease. Returns null when
   * another call holds it: that call applies this request. Run it in the
   * transaction that changes the canonical archive, so a holder never sees
   * one without the other.
   */
  begin(input: {
    action: ProviderArchiveAction;
    conversationId: string;
    force: boolean;
    leaseMs: number;
  }): Trails.Result<ProviderSyncClaim | null, IdentityStoreError> {
    try {
      return transactionResult(this.database, () => {
        const row = this.row(input.conversationId);
        const held =
          row !== null &&
          row.lease_expires_at !== null &&
          row.lease_expires_at > this.dependencies.clock();
        const current = this.archives.getArchive(input.conversationId);
        if (current.isErr()) {
          return current;
        }
        // A holder is cleared when its call settles, so one that remains with
        // a pending archive is the same archive, still running or cut off. It
        // keeps its force; a new or settled archive does not inherit it.
        const unfinished =
          row !== null &&
          row.holder !== null &&
          row.desired_action === input.action &&
          current.value.providerArchive?.status === 'pending';
        const force = input.force || (unfinished && row.force === 1);
        this.database.run(
          `INSERT INTO provider_archive_syncs(conversation_id, desired_action, force)
           VALUES (?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET
             desired_action = excluded.desired_action, force = excluded.force`,
          [input.conversationId, input.action, force ? 1 : 0]
        );
        if (input.action === 'archive') {
          const pending = this.markPending(input.conversationId);
          if (pending.isErr()) {
            return pending;
          }
        }
        return Trails.Result.ok(
          held
            ? null
            : this.claim(input.conversationId, input.action, force, input)
        );
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not start provider archive sync', error)
      );
    }
  }

  /**
   * Settles one provider call. Returns the next claim when the wanted state
   * changed while the call ran, so the caller must call the provider again,
   * or null when its work is done.
   *
   * A call that outlived its lease settles the same way: if it left the
   * provider in an unwanted state it takes the lease back and repairs that,
   * and otherwise it leaves the outcome to the call that replaced it.
   */
  finish(input: {
    claim: ProviderSyncClaim;
    conversationId: string;
    leaseMs: number;
    outcome: ProviderArchiveOutcome;
  }): Trails.Result<ProviderSyncClaim | null, IdentityStoreError> {
    const { claim, conversationId, outcome } = input;
    try {
      return transactionResult(this.database, () => {
        const row = this.row(conversationId);
        if (row === null) {
          return Trails.Result.err(
            new Trails.NotFoundError('Provider archive sync not found')
          );
        }
        if (row.desired_action !== claim.action) {
          const current = this.archives.getArchive(conversationId);
          if (current.isErr()) {
            return current;
          }
          // The late call undid an archive that may already read as synced.
          // An archive made without provider sync has no state to reopen.
          if (
            row.desired_action === 'archive' &&
            current.value.archivedAt !== null &&
            current.value.providerArchive !== null
          ) {
            const pending = this.markPending(conversationId);
            if (pending.isErr()) {
              return pending;
            }
          }
          return Trails.Result.ok(
            this.claim(
              conversationId,
              row.desired_action,
              row.force === 1,
              input
            )
          );
        }
        if (row.holder !== claim.token) {
          return Trails.Result.ok(null);
        }
        this.database.run(
          'UPDATE provider_archive_syncs SET holder = NULL, lease_expires_at = NULL WHERE conversation_id = ?',
          [conversationId]
        );
        return this.record(conversationId, claim.action, outcome);
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not record provider archive state', error)
      );
    }
  }

  /**
   * Until an outcome is recorded the archive reads as pending, so a process
   * that dies during its call leaves it to be retried.
   */
  private markPending(
    conversationId: string
  ): ReturnType<ConversationArchiveRepository['recordProviderArchiveSync']> {
    return this.archives.recordProviderArchiveSync({
      conversationId,
      outcome: { reason: unfinishedArchiveReason, status: 'pending' },
    });
  }

  private record(
    conversationId: string,
    action: ProviderArchiveAction,
    outcome: ProviderArchiveOutcome
  ): Trails.Result<null, IdentityStoreError> {
    const current = this.archives.getArchive(conversationId);
    if (current.isErr()) {
      return current;
    }
    // An active agent keeps no provider state. An agent archived during a
    // restore without provider sync has none either; only a Dispatch version
    // that takes no lease can have recorded `synced` meanwhile.
    const stored =
      action === 'archive' ||
      current.value.providerArchive?.status === 'synced';
    if (current.value.archivedAt === null || !stored) {
      return Trails.Result.ok(null);
    }
    return this.archives
      .recordProviderArchiveSync({
        conversationId,
        outcome:
          action === 'archive'
            ? outcome
            : { reason: lateRestoreReason, status: 'pending' },
      })
      .map(() => null);
  }

  private claim(
    conversationId: string,
    action: ProviderArchiveAction,
    force: boolean,
    { leaseMs }: Readonly<{ leaseMs: number }>
  ): ProviderSyncClaim {
    const token = crypto.randomUUID();
    const now = Date.parse(this.dependencies.clock());
    this.database.run(
      'UPDATE provider_archive_syncs SET holder = ?, lease_expires_at = ? WHERE conversation_id = ?',
      [token, new Date(now + leaseMs).toISOString(), conversationId]
    );
    return { action, force, token };
  }

  private row(conversationId: string): SyncRow | null {
    return this.database
      .query<SyncRow, [string]>(
        'SELECT desired_action, force, holder, lease_expires_at FROM provider_archive_syncs WHERE conversation_id = ?'
      )
      .get(conversationId);
  }
}
