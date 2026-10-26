import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from '../identity/errors.js';
import { internalError } from '../identity/errors.js';
import type { Provider } from '../identity/types.js';
import { sourceFromRow, sourceGenerationFromRow } from './records.js';
import type { SourceGenerationRow, SourceRow } from './records.js';
import type {
  ObservationSource,
  ObservationSourceGeneration,
  ObservationSourceState,
} from './types.js';
import { validProvider, validatePath, validateToken } from './validation.js';

const sourceSelect = `SELECT
  id, source_key, station_id, provider, profile_key, path, created_at
  FROM observation_sources`;

const sourceGenerationSelect = `SELECT
  source_id, generation, device, inode, head_fingerprint, length,
  cursor_offset, checkpoint_hash, reason, created_at
  FROM observation_source_generations`;

export class ObservationSourceRepository {
  private readonly clockTimestamp: () => string;
  private readonly database: Database;

  constructor(database: Database, clockTimestamp: () => string) {
    this.database = database;
    this.clockTimestamp = clockTimestamp;
  }

  ensure(input: {
    key: string;
    path: string;
    profileKey: string;
    provider: Provider;
    stationId: string;
  }): Trails.Result<ObservationSource, IdentityStoreError> {
    const key = validateToken(input.key, 'source key');
    if (key.isErr()) {
      return key;
    }
    const profile = validateToken(input.profileKey, 'profile key', 128);
    if (profile.isErr()) {
      return profile;
    }
    const path = validatePath(input.path);
    if (path.isErr()) {
      return path;
    }
    if (!validProvider(input.provider)) {
      return Trails.Result.err(new Trails.ValidationError('Invalid provider'));
    }
    try {
      const station = this.database
        .query<{ present: number }, [string]>(
          'SELECT 1 AS present FROM stations WHERE id = ?'
        )
        .get(input.stationId);
      if (station === null) {
        return Trails.Result.err(new Trails.NotFoundError('Station not found'));
      }
      const existing = this.byKey(key.value);
      if (existing !== null) {
        return existing.stationId === input.stationId &&
          existing.provider === input.provider &&
          existing.profileKey === profile.value &&
          existing.path === path.value
          ? Trails.Result.ok(existing)
          : Trails.Result.err(
              new Trails.ConflictError('Observation source scope changed')
            );
      }
      this.database.run(
        `INSERT INTO observation_sources(
          source_key, station_id, provider, profile_key, path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          key.value,
          input.stationId,
          input.provider,
          profile.value,
          path.value,
          this.clockTimestamp(),
        ]
      );
      const created = this.byKey(key.value);
      return created === null
        ? Trails.Result.err(
            new Trails.InternalError('Source insert disappeared')
          )
        : Trails.Result.ok(created);
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not ensure observation source', error)
      );
    }
  }

  state(
    sourceId: number
  ): Trails.Result<ObservationSourceState, IdentityStoreError> {
    try {
      const source = this.byId(sourceId);
      if (source === null) {
        return Trails.Result.err(
          new Trails.NotFoundError('Observation source not found')
        );
      }
      return Trails.Result.ok({
        generation: this.currentGeneration(sourceId),
        source,
      });
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not get observation source state', error)
      );
    }
  }

  byKey(key: string): ObservationSource | null {
    const row = this.database
      .query<SourceRow, [string]>(`${sourceSelect} WHERE source_key = ?`)
      .get(key);
    return row === null ? null : sourceFromRow(row);
  }

  byId(id: number): ObservationSource | null {
    const row = this.database
      .query<SourceRow, [number]>(`${sourceSelect} WHERE id = ?`)
      .get(id);
    return row === null ? null : sourceFromRow(row);
  }

  currentGeneration(sourceId: number): ObservationSourceGeneration | null {
    const row = this.database
      .query<SourceGenerationRow, [number]>(
        `${sourceGenerationSelect} WHERE source_id = ? AND is_current = 1`
      )
      .get(sourceId);
    return row === null ? null : sourceGenerationFromRow(row);
  }
}
