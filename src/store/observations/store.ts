import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from '../identity/errors.js';
import { internalError } from '../identity/errors.js';
import type { IdentityStore } from '../identity/store.js';
import { transactionResult } from '../identity/transaction.js';
import type { Provider } from '../identity/types.js';
import { ObservationJournal } from './journal.js';
import { ObservationProjectionRepository } from './projections.js';
import { RexObservationRepository } from './rex.js';
import { migrateObservationDatabase } from './schema.js';
import { ObservationSourceRecordRepository } from './source-records.js';
import { ObservationSourceRepository } from './sources.js';
import { ObservationTimelineRepository } from './timeline.js';
import type {
  ObservationEvent,
  ObservationProjection,
  ObservationSource,
  ObservationSourceGeneration,
  ObservationSourceState,
  ObservationStoreDependencies,
  ObservationTransaction,
  RecordGapInput,
  RecordNativeObservationInput,
  RexObservationInput,
  RexObservationResult,
  SourceRecordPosition,
  SourceRecordResult,
  TimelinePage,
} from './types.js';
import { validateTimestamp } from './validation.js';

const defaultDependencies: ObservationStoreDependencies = {
  clock: () => new Date().toISOString(),
  staleAfterMs: 5 * 60 * 1000,
};

export class ObservationStore {
  private readonly database: Database;
  private readonly dependencies: ObservationStoreDependencies;
  private readonly identityStore: IdentityStore;
  private readonly journal: ObservationJournal;
  private readonly projections: ObservationProjectionRepository;
  private readonly rex: RexObservationRepository;
  private readonly sourceRecords: ObservationSourceRecordRepository;
  private readonly sources: ObservationSourceRepository;
  private readonly timeline: ObservationTimelineRepository;

  constructor(
    identityStore: IdentityStore,
    dependencies: Partial<ObservationStoreDependencies> = {}
  ) {
    this.identityStore = identityStore;
    this.database = identityStore.databaseConnection();
    this.dependencies = { ...defaultDependencies, ...dependencies };
    if (
      !Number.isSafeInteger(this.dependencies.staleAfterMs) ||
      this.dependencies.staleAfterMs < 0
    ) {
      throw new Error('staleAfterMs must be a non-negative integer');
    }
    migrateObservationDatabase(this.database);
    const clockTimestamp = (): string => this.clockTimestamp();
    this.projections = new ObservationProjectionRepository(
      this.database,
      clockTimestamp,
      this.dependencies.staleAfterMs
    );
    this.sources = new ObservationSourceRepository(
      this.database,
      clockTimestamp
    );
    this.journal = new ObservationJournal(
      this.database,
      this.identityStore,
      this.projections,
      this.sources,
      clockTimestamp
    );
    this.sourceRecords = new ObservationSourceRecordRepository(
      this.database,
      this.sources,
      this.journal,
      clockTimestamp
    );
    this.rex = new RexObservationRepository(
      this.database,
      this.identityStore,
      this.journal,
      this.projections,
      clockTimestamp
    );
    this.timeline = new ObservationTimelineRepository(
      this.database,
      this.identityStore
    );
  }

  ensureSource(input: {
    key: string;
    path: string;
    profileKey: string;
    provider: Provider;
    stationId: string;
  }): Trails.Result<ObservationSource, IdentityStoreError> {
    return this.sources.ensure(input);
  }

  getSourceState(
    sourceId: number
  ): Trails.Result<ObservationSourceState, IdentityStoreError> {
    return this.sources.state(sourceId);
  }

  startSourceGeneration(input: {
    device: string;
    expectedGeneration: number;
    headFingerprint: string;
    inode: string;
    length: number;
    reason: string;
    sourceId: number;
  }): Trails.Result<ObservationSourceGeneration, IdentityStoreError> {
    return this.sourceRecords.startGeneration(input);
  }

  ingestSourceRecord(
    position: SourceRecordPosition,
    operation: (
      transaction: ObservationTransaction
    ) => Trails.Result<ObservationEvent | null, Trails.TrailsError>
  ): Trails.Result<
    SourceRecordResult<ObservationEvent | null>,
    IdentityStoreError
  > {
    return this.sourceRecords.ingest(position, operation);
  }

  recordNativeObservation(
    input: RecordNativeObservationInput
  ): Trails.Result<ObservationEvent, IdentityStoreError> {
    try {
      return transactionResult(this.database, () =>
        this.journal.recordNative(input, null, null)
      );
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not record native observation', error)
      );
    }
  }

  recordGap(
    input: RecordGapInput
  ): Trails.Result<ObservationEvent, IdentityStoreError> {
    try {
      return transactionResult(this.database, () =>
        this.journal.recordGap(input, null)
      );
    } catch (error) {
      return Trails.Result.err(internalError('Could not record gap', error));
    }
  }

  recordDisconnect(input: {
    capturedAt: string;
    conversationId?: string;
    sourceId?: number;
  }): Trails.Result<ObservationEvent, IdentityStoreError> {
    return this.recordGap({ ...input, reason: 'disconnect' });
  }

  recordRexObservation(
    input: RexObservationInput
  ): Trails.Result<RexObservationResult, IdentityStoreError> {
    return this.rex.record(input);
  }

  markConversationSeen(
    conversationId: string
  ): Trails.Result<ObservationProjection, IdentityStoreError> {
    try {
      const updated = this.projections.markSeen(conversationId);
      return updated === null
        ? Trails.Result.err(
            new Trails.NotFoundError('Observation projection not found')
          )
        : Trails.Result.ok(updated);
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not mark conversation completion seen', error)
      );
    }
  }

  getProjection(
    conversationId: string
  ): Trails.Result<ObservationProjection, IdentityStoreError> {
    try {
      const projection = this.projections.get(conversationId);
      return projection === null
        ? Trails.Result.err(
            new Trails.NotFoundError('Observation projection not found')
          )
        : Trails.Result.ok(projection);
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not get observation projection', error)
      );
    }
  }

  listProjections(): Trails.Result<
    ObservationProjection[],
    IdentityStoreError
  > {
    try {
      return Trails.Result.ok(this.projections.list());
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not list observation projections', error)
      );
    }
  }

  listTimeline(input: {
    afterSequence?: number;
    conversationId: string;
    limit?: number;
    throughSequence?: number;
  }): Trails.Result<TimelinePage, IdentityStoreError> {
    return this.timeline.list(input);
  }

  listLatestTimeline(input: {
    conversationId: string;
    limit?: number;
  }): Trails.Result<TimelinePage, IdentityStoreError> {
    return this.timeline.listLatest(input);
  }

  private clockTimestamp(): string {
    const timestamp = validateTimestamp(this.dependencies.clock());
    if (timestamp.isErr()) {
      throw new Error('Observation clock returned an invalid timestamp');
    }
    return timestamp.value;
  }
}
