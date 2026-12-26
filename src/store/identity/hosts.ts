import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from './errors.js';
import { internalError, isUniqueConstraintError } from './errors.js';
import { validateIdentityId } from './ids.js';
import type { HostRow } from './records.js';
import { hostFromRow } from './records.js';
import { normalizeHostName } from './references.js';
import type { IdentityStoreDependencies, Host } from './types.js';

export class HostRepository {
  private readonly database: Database;
  private readonly dependencies: IdentityStoreDependencies;

  constructor(database: Database, dependencies: IdentityStoreDependencies) {
    this.database = database;
    this.dependencies = dependencies;
  }

  ensure(input: {
    id?: string;
    name: string;
  }): Trails.Result<Host, IdentityStoreError> {
    const name = input.name.trim();
    if (name.length === 0 || name.length > 80) {
      return Trails.Result.err(new Trails.ValidationError('Invalid host name'));
    }
    const normalized = normalizeHostName(name);
    if (input.id !== undefined) {
      const valid = validateIdentityId(input.id, 'ho');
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
              'Host name belongs to a different identity'
            )
          );
        }
        return Trails.Result.ok(hostFromRow(existing));
      }
      attemptedId ??= this.dependencies.idGenerator('ho');
      const valid = validateIdentityId(attemptedId, 'ho');
      if (valid.isErr()) {
        return valid;
      }
      const existingId = this.findById(attemptedId);
      if (existingId !== null) {
        return Trails.Result.err(
          new Trails.ConflictError('Host identity belongs to a different name')
        );
      }
      const createdAt = this.dependencies.clock();
      this.database.run(
        'INSERT INTO hosts(id, name, name_norm, created_at) VALUES (?, ?, ?, ?)',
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
                'Host name belongs to a different identity'
              )
            );
          }
          return Trails.Result.ok(hostFromRow(raced));
        }
        if (attemptedId !== undefined && this.findById(attemptedId) !== null) {
          return Trails.Result.err(
            new Trails.ConflictError(
              'Host identity belongs to a different name'
            )
          );
        }
        return Trails.Result.err(
          new Trails.AlreadyExistsError('Host identity already exists')
        );
      }
      return Trails.Result.err(internalError('Could not ensure host', error));
    }
  }

  exists(id: string): boolean {
    return (
      this.database
        .query<{ present: number }, [string]>(
          'SELECT 1 AS present FROM hosts WHERE id = ?'
        )
        .get(id) !== null
    );
  }

  nameOf(id: string): string | null {
    return this.findById(id)?.name ?? null;
  }

  private findByName(name: string): HostRow | null {
    return this.database
      .query<HostRow, [string]>(
        'SELECT id, name, created_at FROM hosts WHERE name_norm = ?'
      )
      .get(name);
  }

  private findById(id: string): HostRow | null {
    return this.database
      .query<HostRow, [string]>(
        'SELECT id, name, created_at FROM hosts WHERE id = ?'
      )
      .get(id);
  }
}
