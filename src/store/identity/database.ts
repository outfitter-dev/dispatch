import { Database } from 'bun:sqlite';
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';

import * as Trails from '@ontrails/core';

import { internalError } from './errors.js';
import { createIdentityId } from './ids.js';
import { migrateIdentityDatabase } from './schema.js';
import type { IdentityStoreDependencies } from './types.js';

export type IdentityDatabase = Database;

export const defaultIdentityStoreDependencies: IdentityStoreDependencies = {
  clock: () => new Date().toISOString(),
  idGenerator: createIdentityId,
};

const isMissingFileError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

const secureDatabaseFile = (path: string, createIfMissing: boolean): void => {
  const existingFlags = constants.O_RDWR + constants.O_NOFOLLOW;
  let descriptor: number;
  try {
    descriptor = openSync(path, existingFlags);
  } catch (error) {
    if (!isMissingFileError(error) || !createIfMissing) {
      throw error;
    }
    descriptor = openSync(
      path,
      existingFlags + constants.O_CREAT + constants.O_EXCL,
      0o600
    );
  }
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new Error('Identity database path must be a regular file');
    }
    fchmodSync(descriptor, 0o600);
  } finally {
    closeSync(descriptor);
  }
};

const secureSidecars = (path: string): void => {
  for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
    try {
      secureDatabaseFile(sidecar, false);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }
};

export const openIdentityDatabase = (
  path: string
): Trails.Result<IdentityDatabase, Trails.InternalError> => {
  let database: Database | undefined;
  try {
    const inMemory = path === ':memory:';
    if (!inMemory) {
      secureDatabaseFile(path, true);
      secureSidecars(path);
    }
    database = new Database(path, { create: inMemory, strict: true });
    database.run('PRAGMA foreign_keys = ON');
    database.run('PRAGMA busy_timeout = 1000');
    if (!inMemory) {
      database.run('PRAGMA journal_mode = WAL');
    }
    migrateIdentityDatabase(database);
    if (!inMemory) {
      secureDatabaseFile(path, false);
      secureSidecars(path);
    }
    return Trails.Result.ok(database);
  } catch (error) {
    database?.close();
    return Trails.Result.err(
      internalError('Could not open identity database', error)
    );
  }
};
