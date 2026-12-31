import { Database } from 'bun:sqlite';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
} from 'node:fs';

import * as Trails from '@ontrails/core';

import { migrateAcpProvider } from './acp-provider-migration.js';
import { migrateConversationArchive } from './archive-migration.js';
import { internalError } from './errors.js';
import { migrateStationToHost } from './host-migration.js';
import { createIdentityId } from './ids.js';
import { migrateLaunchedCliVersion } from './launched-cli-version-migration.js';
import { migrateProviderSync } from './provider-sync-migration.js';
import { migrateIdentityDatabase } from './schema.js';
import type { IdentityStoreDependencies } from './types.js';

export type IdentityDatabase = Database;

export const defaultIdentityStoreDependencies: IdentityStoreDependencies = {
  clock: () => new Date().toISOString(),
  idGenerator: createIdentityId,
};

export const pingIdentityDatabase = (
  database: Database
): Trails.Result<{ status: 'healthy' }, Trails.InternalError> => {
  try {
    const migration = database
      .query<{ version: number }, []>(
        'SELECT version FROM schema_migrations WHERE version = 1'
      )
      .get();
    if (migration?.version !== 1) {
      return Trails.Result.err(
        new Trails.InternalError('Identity database schema is unavailable')
      );
    }
    return Trails.Result.ok({ status: 'healthy' });
  } catch (error) {
    return Trails.Result.err(
      internalError('Identity database health check failed', error)
    );
  }
};

const isMissingFileError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

const isExistingFileError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'EEXIST';

// Closing any descriptor for an open SQLite file can drop the process's
// POSIX locks, including WAL shared-memory locks held by other connections.
// Inspect existing private files without opening a second descriptor.
const privateFile = (path: string): boolean | undefined => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) {
    return undefined;
  }
  if (!info.isFile()) {
    throw new Error('Identity database path must be a regular file');
  }
  // oxlint-disable-next-line no-bitwise -- Inspect all permission and special bits.
  return (info.mode & 0o7777) === 0o600;
};

/**
 * Makes the database file private to its owner, creating it when asked.
 * `open` is replaceable so a test can interleave another process.
 */
export const secureDatabaseFile = (
  path: string,
  createIfMissing: boolean,
  open: typeof openSync = openSync
): void => {
  if (privateFile(path)) {
    return;
  }
  const existingFlags = constants.O_RDWR + constants.O_NOFOLLOW;
  let descriptor: number;
  try {
    descriptor = open(path, existingFlags);
  } catch (error) {
    if (!isMissingFileError(error) || !createIfMissing) {
      throw error;
    }
    try {
      descriptor = open(
        path,
        existingFlags + constants.O_CREAT + constants.O_EXCL,
        0o600
      );
    } catch (createError) {
      if (!isExistingFileError(createError)) {
        throw createError;
      }
      // Another process created the file between the two opens. Open it as an
      // existing file, which still refuses a link in its place.
      descriptor = open(path, existingFlags);
    }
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
    migrateAcpProvider(database);
    migrateStationToHost(database);
    migrateConversationArchive(database);
    migrateProviderSync(database);
    migrateLaunchedCliVersion(database);
    // SQLite inherits the private database mode for new sidecars. Verify
    // without open/close, and fail closed on an unexpected replacement.
    if (
      !inMemory &&
      (!privateFile(path) ||
        privateFile(`${path}-wal`) === false ||
        privateFile(`${path}-shm`) === false)
    ) {
      throw new Error('Identity database files must be owner-private');
    }
    return Trails.Result.ok(database);
  } catch (error) {
    database?.close();
    return Trails.Result.err(
      internalError('Could not open identity database', error)
    );
  }
};
