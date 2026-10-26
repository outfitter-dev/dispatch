import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import * as Trails from '@ontrails/core';

import { openIdentityStore } from '../store/identity/store.js';
import type { IdentityStore } from '../store/identity/store.js';

const storePath = (
  env: Record<string, string | undefined> | undefined
): string => {
  const configured = env?.DISPATCH_NEXT_DB;
  if (configured !== undefined) {
    if (!isAbsolute(configured)) {
      throw new Trails.InternalError(
        'DISPATCH_NEXT_DB must be an absolute path'
      );
    }
    return configured;
  }
  const stateRoot =
    env?.XDG_STATE_HOME ??
    join(env?.HOME ?? process.env.HOME ?? process.cwd(), '.local', 'state');
  return join(stateRoot, 'dispatch-next', 'dispatch.db');
};

const createStore = (
  env: Record<string, string | undefined> | undefined
): Trails.Result<IdentityStore, Error> => {
  try {
    const path = storePath(env);
    mkdirSync(dirname(path), { mode: 0o700, recursive: true });
    const opened = openIdentityStore(path);
    return opened.isErr()
      ? Trails.Result.err(opened.error)
      : Trails.Result.ok(opened.value);
  } catch (error) {
    return Trails.Result.err(
      error instanceof Error
        ? error
        : new Trails.InternalError('Could not prepare identity store')
    );
  }
};

export const identityStoreResource = Trails.resource<IdentityStore>(
  'store.identity',
  {
    create: (context) => createStore(context.env),
    dispose: (store) => store.close(),
    health: () => Trails.Result.ok({ status: 'healthy' }),
    mock: () => openIdentityStore(':memory:').unwrap(),
  }
);
