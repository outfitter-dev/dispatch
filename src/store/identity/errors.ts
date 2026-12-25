import { SQLiteError } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

export type IdentityStoreError = Trails.TrailsError;

const errorCause = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

export const internalError = (
  message: string,
  error: unknown
): Trails.InternalError =>
  new Trails.InternalError(message, { cause: errorCause(error) });

const TRANSIENT_SQLITE_CODE = /^SQLITE_(?:BUSY|FULL|IOERR|LOCKED)/u;

/**
 * Whether a store operation failed because of the database's state right now
 * (locked, full, unreadable) and not because of what was asked of it, so the
 * same call can succeed later.
 */
export const isTransientStoreError = (error: Trails.TrailsError): boolean =>
  error instanceof Trails.InternalError &&
  error.cause instanceof SQLiteError &&
  TRANSIENT_SQLITE_CODE.test(error.cause.code ?? '');

export const isUniqueConstraintError = (error: unknown): boolean =>
  errorCause(error).message.includes('UNIQUE constraint failed');
