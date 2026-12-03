import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from './errors.js';
import { internalError, isUniqueConstraintError } from './errors.js';
import { validateIdentityId } from './ids.js';
import type { StationRow } from './records.js';
import { stationFromRow } from './records.js';
import type { IdentityStoreDependencies, Station } from './types.js';

export class StationRepository {
  private readonly database: Database;
  private readonly dependencies: IdentityStoreDependencies;

  constructor(database: Database, dependencies: IdentityStoreDependencies) {
    this.database = database;
    this.dependencies = dependencies;
  }

  ensure(input: {
    id?: string;
    name: string;
  }): Trails.Result<Station, IdentityStoreError> {
    const name = input.name.trim();
    if (name.length === 0 || name.length > 80) {
      return Trails.Result.err(
        new Trails.ValidationError('Invalid station name')
      );
    }
    const normalized = name.toLocaleLowerCase('en-US');
    if (input.id !== undefined) {
      const valid = validateIdentityId(input.id, 'st');
      if (valid.isErr()) {
        return valid;
      }
    }
    let attemptedId = input.id;
    try {
      const existing = this.findByName(normalized);
      if (existing !== null) {
        if (input.id !== undefined && existing.id !== input.id) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Station name belongs to a different identity'
            )
          );
        }
        return Trails.Result.ok(stationFromRow(existing));
      }
      attemptedId ??= this.dependencies.idGenerator('st');
      const valid = validateIdentityId(attemptedId, 'st');
      if (valid.isErr()) {
        return valid;
      }
      const existingId = this.findById(attemptedId);
      if (existingId !== null) {
        return Trails.Result.err(
          new Trails.ConflictError(
            'Station identity belongs to a different name'
          )
        );
      }
      const createdAt = this.dependencies.clock();
      this.database.run(
        'INSERT INTO stations(id, name, name_norm, created_at) VALUES (?, ?, ?, ?)',
        [attemptedId, name, normalized, createdAt]
      );
      return Trails.Result.ok({ createdAt, id: attemptedId, name });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const raced = this.findByName(normalized);
        if (raced !== null) {
          if (input.id !== undefined && raced.id !== input.id) {
            return Trails.Result.err(
              new Trails.ConflictError(
                'Station name belongs to a different identity'
              )
            );
          }
          return Trails.Result.ok(stationFromRow(raced));
        }
        if (attemptedId !== undefined && this.findById(attemptedId) !== null) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Station identity belongs to a different name'
            )
          );
        }
        return Trails.Result.err(
          new Trails.AlreadyExistsError('Station identity already exists')
        );
      }
      return Trails.Result.err(
        internalError('Could not ensure station', error)
      );
    }
  }

  exists(id: string): boolean {
    return (
      this.database
        .query<{ present: number }, [string]>(
          'SELECT 1 AS present FROM stations WHERE id = ?'
        )
        .get(id) !== null
    );
  }

  private findByName(name: string): StationRow | null {
    return this.database
      .query<StationRow, [string]>(
        'SELECT id, name, created_at FROM stations WHERE name_norm = ?'
      )
      .get(name);
  }

  private findById(id: string): StationRow | null {
    return this.database
      .query<StationRow, [string]>(
        'SELECT id, name, created_at FROM stations WHERE id = ?'
      )
      .get(id);
  }
}
