import type { Database } from 'bun:sqlite';

import type { Result } from '@ontrails/core';

/**
 * Bun commits a transaction when its callback returns, including Result.err.
 * Convert only that expected control path into a private thrown sentinel so
 * SQLite rolls back, then restore the original typed result at the boundary.
 * Unexpected database exceptions continue to the caller unchanged.
 */
export const transactionResult = <TValue, TError>(
  database: Database,
  operation: () => Result<TValue, TError>
): Result<TValue, TError> => {
  const rollbackSentinel = new Error('identity transaction rollback');
  let failedResult: Result<TValue, TError> | undefined;
  try {
    return database
      .transaction(() => {
        const result = operation();
        if (result.isErr()) {
          failedResult = result;
          throw rollbackSentinel;
        }
        return result;
      })
      .immediate();
  } catch (error) {
    if (error === rollbackSentinel && failedResult !== undefined) {
      return failedResult;
    }
    throw error;
  }
};
