import type { Database } from 'bun:sqlite';

import {
  ConflictError,
  NotFoundError,
  Result,
  ValidationError,
  trail,
} from '@ontrails/core';
import type { TrailContext, TrailsError } from '@ontrails/core';

import {
  historyInput,
  historyOutput,
  indexInput,
  indexOutput,
} from '../history/contract.js';
import { indexHistory } from '../history/index.js';
import { queryHistory } from '../history/query.js';
import type { HistoryEnv } from '../history/sources.js';
import { dispatchScopes } from '../permits.js';
import { localHostEnv } from '../services/host-env.js';
import { identityStoreResource } from '../services/identity.js';
import { internalError } from '../store/identity/errors.js';
import { resolveLocalHostId } from '../store/identity/local-host.js';

const onHost = <T>(
  context: TrailContext,
  operation: (db: Database, hostId: string, env: HistoryEnv) => T
): Result<T, TrailsError> => {
  const env = localHostEnv(context);
  if (env.isErr()) {
    return env;
  }
  const db = identityStoreResource.from(context).databaseConnection();
  try {
    const hostId = resolveLocalHostId(db, env.value);
    if (hostId === null) {
      return Result.err(
        new ValidationError('Select a registered local Dispatch host')
      );
    }
    return Result.ok(operation(db, hostId, env.value));
  } catch (error) {
    if (
      error instanceof ValidationError ||
      error instanceof NotFoundError ||
      error instanceof ConflictError
    ) {
      return Result.err(error);
    }
    return Result.err(
      internalError('Could not access local conversation history', error)
    );
  }
};

export const historyIndex = trail('history.index', {
  allowedSurfaces: ['cli'],
  description:
    'Index bounded pages of local Claude and Codex transcripts, continue a source or explicitly clear its derived entries.',
  implementation: (input, context) => {
    if (context.dryRun) {
      return Result.err(
        new ValidationError(
          'Use history query to inspect the index without changing it'
        )
      );
    }
    return onHost(context, (db, hostId, env) =>
      indexHistory(db, hostId, env, input)
    );
  },
  input: indexInput,
  intent: 'write',
  output: indexOutput,
  permit: { scopes: [dispatchScopes.admin] },
  resources: [identityStoreResource],
});

export const historyQuery = trail('history.query', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'List local indexed conversations, read one or search their items. Check partial and stale even when there are no hits.',
  implementation: (input, context) =>
    onHost(context, (db, hostId) => queryHistory(db, hostId, input)),
  input: historyInput,
  intent: 'read',
  output: historyOutput,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});
