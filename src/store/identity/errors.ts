import * as Trails from '@ontrails/core';

export type IdentityStoreError = Trails.TrailsError;

const errorCause = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

export const internalError = (
  message: string,
  error: unknown
): Trails.InternalError =>
  new Trails.InternalError(message, { cause: errorCause(error) });

export const isUniqueConstraintError = (error: unknown): boolean =>
  errorCause(error).message.includes('UNIQUE constraint failed');
