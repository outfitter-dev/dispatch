import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from '../identity/errors.js';
import { internalError } from '../identity/errors.js';
import type { IdentityStore } from '../identity/store.js';
import { transactionResult } from '../identity/transaction.js';
import type { NativeKey, Provider, RuntimeBinding } from '../identity/types.js';
import type { ObservationJournal } from './journal.js';
import type { ObservationProjectionRepository } from './projections.js';
import type { RexObservationInput, RexObservationResult } from './types.js';
import { validateRexInput } from './validation.js';

const bindingMatches = (
  binding: RuntimeBinding,
  input: RexObservationInput
): boolean =>
  binding.nativeConversationId === input.nativeKey.nativeConversationId &&
  binding.profileKey === input.nativeKey.profileKey &&
  binding.provider === input.nativeKey.provider &&
  binding.stationId === input.nativeKey.stationId &&
  binding.processPid === input.processPid &&
  binding.rexBlockId === input.rexBlockId &&
  binding.rexInstanceId === input.rexInstanceId &&
  binding.rexServer === input.rexServer &&
  binding.rexSessionId === input.rexSessionId;

export class RexObservationRepository {
  private readonly clockTimestamp: () => string;
  private readonly database: Database;
  private readonly identityStore: IdentityStore;
  private readonly journal: ObservationJournal;
  private readonly projections: ObservationProjectionRepository;

  constructor(
    database: Database,
    identityStore: IdentityStore,
    journal: ObservationJournal,
    projections: ObservationProjectionRepository,
    clockTimestamp: () => string
  ) {
    this.database = database;
    this.identityStore = identityStore;
    this.journal = journal;
    this.projections = projections;
    this.clockTimestamp = clockTimestamp;
  }

  record(
    input: RexObservationInput
  ): Trails.Result<RexObservationResult, IdentityStoreError> {
    const validated = validateRexInput(input);
    if (validated.isErr()) {
      return validated;
    }
    try {
      return transactionResult(this.database, () => {
        const conversationId = this.conversationIdFor(input.nativeKey);
        if (conversationId === null) {
          return Trails.Result.err(
            new Trails.NotFoundError('Native conversation is not registered')
          );
        }
        const current = this.identityStore.currentBinding(conversationId);
        if (current.isErr()) {
          return current;
        }
        const currentGeneration = current.value?.generation ?? 0;
        if (currentGeneration !== input.expectedGeneration) {
          return Trails.Result.err(
            new Trails.ConflictError('Stale binding generation')
          );
        }
        const matches =
          current.value !== null && bindingMatches(current.value, input);
        if (!input.corroborated) {
          return this.unverifiedResult(conversationId, current.value);
        }
        let binding = current.value;
        if (input.corroborated && !matches) {
          if (binding?.authority === 'manage') {
            return this.unverifiedResult(conversationId, binding);
          }
          const bound = this.identityStore.bindRuntime({
            authority: 'observe',
            conversationId,
            expectedGeneration: input.expectedGeneration,
            nativeKey: input.nativeKey,
            processPid: input.processPid,
            rexBlockId: input.rexBlockId,
            rexInstanceId: input.rexInstanceId,
            rexServer: input.rexServer,
            rexSessionId: input.rexSessionId,
          });
          if (bound.isErr()) {
            return bound;
          }
          binding = bound.value;
        }
        const event = this.journal.insert(
          {
            capturedAt: this.clockTimestamp(),
            conversationId,
            eventName: 'RexObservation',
            kind: 'rex',
            metadata: {
              corroborated: input.corroborated,
              process_pid: input.processPid,
              rex_block_id: input.rexBlockId,
              rex_instance_id: input.rexInstanceId,
              rex_server: input.rexServer,
              rex_session_id: input.rexSessionId,
            },
            provider: input.nativeKey.provider,
          },
          null
        );
        // A Rex process match corroborates routing only. Presence is projected
        // exclusively from native lifecycle hooks, never from a live PID.
        this.projections.advanceSequence(conversationId, event.sequence);
        return Trails.Result.ok({
          binding,
          event,
          verified: input.corroborated,
        });
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not record Rex observation', error)
      );
    }
  }

  private unverifiedResult(
    conversationId: string,
    binding: RuntimeBinding | null
  ): Trails.Result<RexObservationResult, IdentityStoreError> {
    const event = this.journal.recordGap(
      {
        capturedAt: this.clockTimestamp(),
        conversationId,
        reason: 'unverified_rex_binding',
      },
      null
    );
    return event.isErr()
      ? event
      : Trails.Result.ok({
          binding,
          event: event.value,
          verified: false,
        });
  }

  private conversationIdFor(nativeKey: NativeKey): string | null {
    return (
      this.database
        .query<{ conversation_id: string }, [string, Provider, string, string]>(
          `SELECT conversation_id FROM native_keys
           WHERE station_id = ? AND provider = ? AND profile_key = ?
             AND native_conversation_id = ?`
        )
        .get(
          nativeKey.stationId,
          nativeKey.provider,
          nativeKey.profileKey.trim(),
          nativeKey.nativeConversationId.trim()
        )?.conversation_id ?? null
    );
  }
}
