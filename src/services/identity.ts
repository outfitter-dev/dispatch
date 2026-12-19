import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import * as Trails from '@ontrails/core';

import { openIdentityStore } from '../store/identity/store.js';
import type { IdentityStore } from '../store/identity/store.js';

export const resolveIdentityStorePath = (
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
  const configuredStateRoot = env?.XDG_STATE_HOME;
  if (
    configuredStateRoot !== undefined &&
    configuredStateRoot.trim().length > 0
  ) {
    if (!isAbsolute(configuredStateRoot)) {
      throw new Trails.InternalError(
        'XDG_STATE_HOME must be an absolute path when set'
      );
    }
    return join(configuredStateRoot, 'dispatch-next', 'dispatch.db');
  }
  const configuredHome = env?.HOME;
  if (
    configuredHome !== undefined &&
    configuredHome.trim().length > 0 &&
    !isAbsolute(configuredHome)
  ) {
    throw new Trails.InternalError('HOME must be an absolute path when set');
  }
  const home =
    configuredHome === undefined || configuredHome.trim().length === 0
      ? homedir()
      : configuredHome;
  if (!isAbsolute(home)) {
    throw new Trails.InternalError('Could not resolve an absolute home path');
  }
  const stateRoot = join(home, '.local', 'state');
  return join(stateRoot, 'dispatch-next', 'dispatch.db');
};

const createStore = (
  env: Record<string, string | undefined> | undefined
): Trails.Result<IdentityStore, Error> => {
  try {
    const path = resolveIdentityStorePath(env);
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
    health: (store) => store.health(),
    mock: () => openIdentityStore(':memory:').unwrap(),
  }
);

/** An identity store opened through Trails resource resolution. */
export interface IdentityStoreScope {
  /** Release the scope and dispose the store it created. */
  readonly drain: () => Promise<
    Trails.Result<Trails.ResourceDrainReport, Error>
  >;
  readonly identity: IdentityStore;
}

/**
 * Open the identity store for a host-owned lifecycle (CLI command, daemon,
 * server) with `createResources`, so the caller ends it with `drain()`
 * instead of pairing `create` and `dispose` by hand.
 */
export const openIdentityStoreScope = async (options: {
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
}): Promise<Trails.Result<IdentityStoreScope, Error>> => {
  const scope = await Trails.createResources(
    { resources: [identityStoreResource] },
    Trails.createTrailContext({
      cwd: options.cwd,
      env: options.env,
      workspaceRoot: options.cwd,
    })
  );
  if (scope.isErr()) {
    return scope;
  }
  return Trails.Result.ok({
    drain: scope.value.drain,
    identity: identityStoreResource.from(scope.value.ctx),
  });
};
