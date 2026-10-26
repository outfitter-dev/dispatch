import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from '../identity/errors.js';
import { internalError } from '../identity/errors.js';
import { transactionResult } from '../identity/transaction.js';
import { EVENT_SELECT } from './journal.js';
import type { ObservationJournal } from './journal.js';
import { eventFromRow } from './records.js';
import type { EventRow } from './records.js';
import type { ObservationSourceRepository } from './sources.js';
import type {
  ObservationEvent,
  ObservationGapReason,
  ObservationSourceGeneration,
  ObservationTransaction,
  SourceRecordPosition,
  SourceRecordResult,
} from './types.js';
import {
  validateNonNegativeInteger,
  validateSourceRecordPosition,
  validateToken,
} from './validation.js';

const isGenerationGapReason = (value: string): value is ObservationGapReason =>
  value === 'source_mutated' ||
  value === 'source_replaced' ||
  value === 'source_truncated';

export class ObservationSourceRecordRepository {
  private readonly clockTimestamp: () => string;
  private readonly database: Database;
  private readonly journal: ObservationJournal;
  private readonly sources: ObservationSourceRepository;

  constructor(
    database: Database,
    sources: ObservationSourceRepository,
    journal: ObservationJournal,
    clockTimestamp: () => string
  ) {
    this.database = database;
    this.sources = sources;
    this.journal = journal;
    this.clockTimestamp = clockTimestamp;
  }

  startGeneration(input: {
    device: string;
    expectedGeneration: number;
    headFingerprint: string;
    inode: string;
    length: number;
    reason: string;
    sourceId: number;
  }): Trails.Result<ObservationSourceGeneration, IdentityStoreError> {
    const expected = validateNonNegativeInteger(
      input.expectedGeneration,
      'expected source generation'
    );
    if (expected.isErr()) {
      return expected;
    }
    const length = validateNonNegativeInteger(input.length, 'source length');
    if (length.isErr()) {
      return length;
    }
    const device = validateToken(input.device, 'source device');
    if (device.isErr()) {
      return device;
    }
    const inode = validateToken(input.inode, 'source inode');
    if (inode.isErr()) {
      return inode;
    }
    const fingerprint = validateToken(
      input.headFingerprint,
      'source head fingerprint'
    );
    if (fingerprint.isErr()) {
      return fingerprint;
    }
    const reason = validateToken(input.reason, 'source generation reason');
    if (reason.isErr()) {
      return reason;
    }
    try {
      return transactionResult(this.database, () => {
        if (this.sources.byId(input.sourceId) === null) {
          return Trails.Result.err(
            new Trails.NotFoundError('Observation source not found')
          );
        }
        const current = this.sources.currentGeneration(input.sourceId);
        const currentNumber = current?.generation ?? 0;
        if (currentNumber !== expected.value) {
          return Trails.Result.err(
            new Trails.ConflictError('Stale observation source generation')
          );
        }
        const now = this.clockTimestamp();
        if (current !== null) {
          this.database.run(
            `UPDATE observation_source_generations
             SET is_current = 0, ended_at = ?
             WHERE source_id = ? AND generation = ?`,
            [now, input.sourceId, current.generation]
          );
        }
        const generation = currentNumber + 1;
        this.database.run(
          `INSERT INTO observation_source_generations(
            source_id, generation, device, inode, head_fingerprint, length,
            cursor_offset, checkpoint_hash, reason, created_at, ended_at,
            is_current
          ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, NULL, 1)`,
          [
            input.sourceId,
            generation,
            device.value,
            inode.value,
            fingerprint.value,
            length.value,
            reason.value,
            now,
          ]
        );
        if (current !== null && isGenerationGapReason(reason.value)) {
          const gap = this.journal.recordGap(
            {
              capturedAt: now,
              reason: reason.value,
              sourceId: input.sourceId,
            },
            null
          );
          if (gap.isErr()) {
            return gap;
          }
        }
        const created = this.sources.currentGeneration(input.sourceId);
        return created === null
          ? Trails.Result.err(
              new Trails.InternalError('Source generation insert disappeared')
            )
          : Trails.Result.ok(created);
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not start observation source generation', error)
      );
    }
  }

  ingest(
    position: SourceRecordPosition,
    operation: (
      transaction: ObservationTransaction
    ) => Trails.Result<ObservationEvent | null, Trails.TrailsError>
  ): Trails.Result<
    SourceRecordResult<ObservationEvent | null>,
    IdentityStoreError
  > {
    const validation = validateSourceRecordPosition(position);
    if (validation.isErr()) {
      return validation;
    }
    try {
      return transactionResult<
        SourceRecordResult<ObservationEvent | null>,
        IdentityStoreError
      >(this.database, () => {
        const source = this.sources.byId(position.sourceId);
        if (source === null) {
          return Trails.Result.err(
            new Trails.NotFoundError('Observation source not found')
          );
        }
        const generation = this.sources.currentGeneration(position.sourceId);
        if (
          generation === null ||
          generation.generation !== position.generation
        ) {
          return Trails.Result.err(
            new Trails.ConflictError('Observation source generation is stale')
          );
        }
        const replay = this.replayed(position);
        if (replay !== undefined) {
          return Trails.Result.ok({ replayed: true, value: replay });
        }
        if (generation.cursorOffset !== position.byteStart) {
          return Trails.Result.err(
            new Trails.ConflictError('Observation source cursor is stale')
          );
        }
        const result = operation(
          this.journal.sourceTransaction(source, {
            byteEnd: position.byteEnd,
            byteStart: position.byteStart,
            generation: position.generation,
            recordHash: position.recordHash,
            sourceId: position.sourceId,
          })
        );
        if (result.isErr()) {
          return result;
        }
        this.database.run(
          `INSERT INTO observation_source_receipts(
            source_id, source_generation, byte_start, byte_end, record_hash,
            event_sequence
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            position.sourceId,
            position.generation,
            position.byteStart,
            position.byteEnd,
            position.recordHash,
            result.value?.sequence ?? null,
          ]
        );
        this.database.run(
          `UPDATE observation_source_generations
           SET cursor_offset = ?, checkpoint_hash = ?, length = ?
           WHERE source_id = ? AND generation = ? AND is_current = 1`,
          [
            position.byteEnd,
            position.checkpointHash,
            position.length,
            position.sourceId,
            position.generation,
          ]
        );
        return Trails.Result.ok({ replayed: false, value: result.value });
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not ingest observation source record', error)
      );
    }
  }

  private replayed(
    position: SourceRecordPosition
  ): ObservationEvent | null | undefined {
    const receipt = this.database
      .query<
        { byte_end: number; event_sequence: number | null },
        [number, number, number, string]
      >(
        `SELECT byte_end, event_sequence FROM observation_source_receipts
         WHERE source_id = ? AND source_generation = ? AND byte_start = ?
           AND record_hash = ?`
      )
      .get(
        position.sourceId,
        position.generation,
        position.byteStart,
        position.recordHash
      );
    if (receipt === null) {
      return undefined;
    }
    if (receipt.byte_end !== position.byteEnd) {
      throw new Error('Source replay bounds changed');
    }
    if (receipt.event_sequence === null) {
      return null;
    }
    const row = this.database
      .query<EventRow, [number]>(`${EVENT_SELECT} WHERE sequence = ?`)
      .get(receipt.event_sequence);
    if (row === null) {
      throw new Error('Source receipt event is missing');
    }
    return eventFromRow(row);
  }
}
