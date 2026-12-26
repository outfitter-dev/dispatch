import { executeTrail, Result, TrailsError } from '@ontrails/core';
import type { z } from 'zod';

import { localOperatorPermit } from '../permits.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import { identityStoreResource } from '../services/identity.js';
import type { IdentityStore } from '../store/identity/store.js';
import {
  ensuredWorkspaceSchema,
  runtimeWorkspaceEnsure,
} from '../trails/runtime-admin.js';
import { internalError } from '../store/identity/errors.js';
import type { DispatchConfig, WorkspaceSettings } from './config.js';

const isLocalUnixRexServer = (value: string | undefined): value is string =>
  typeof value === 'string' &&
  value.startsWith('unix:///') &&
  value.length >= 9 &&
  !value.includes('\0');

export const discoverLocalRexServer = (
  configRexServer: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  probeWhoami?: () => string | undefined
): string | undefined => {
  if (isLocalUnixRexServer(configRexServer)) {
    return configRexServer;
  }
  if (isLocalUnixRexServer(env.REX_SERVER)) {
    return env.REX_SERVER;
  }
  if (probeWhoami !== undefined) {
    const probed = probeWhoami();
    return isLocalUnixRexServer(probed) ? probed : undefined;
  }
  const rexBin = Bun.which('rex');
  if (rexBin === null) {
    return undefined;
  }
  const result = Bun.spawnSync([rexBin, 'whoami', '--json'], {
    env: { ...env },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  if (result.exitCode !== 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(result.stdout.toString('utf-8')) as {
      endpoint?: unknown;
    };
    return typeof parsed.endpoint === 'string' &&
      isLocalUnixRexServer(parsed.endpoint)
      ? parsed.endpoint
      : undefined;
  } catch {
    return undefined;
  }
};

export const resolveLocalHostName = (
  config: DispatchConfig,
  env: NodeJS.ProcessEnv
): string =>
  env.DISPATCH_HOST_NAME ??
  env.DISPATCH_STATION_NAME ??
  config.hostName ??
  'local';

type EnsuredWorkspace = z.infer<typeof ensuredWorkspaceSchema>;

/**
 * Creates, verifies or replaces the host's Dispatch-owned Rex session. Returns
 * null when this machine has no local Rex server to hold one.
 */
export const ensureLocalWorkspace = async (
  identity: IdentityStore,
  options: Readonly<{
    config: DispatchConfig;
    env: NodeJS.ProcessEnv;
    hostName: string;
    /** Names the server to use. A recorded session on another one is refused. */
    rexServer?: string;
    tuiTab?: WorkspaceSettings['tuiTab'];
  }>
): Promise<Result<EnsuredWorkspace | null, TrailsError>> => {
  const { config, env, hostName, rexServer, tuiTab } = options;
  const host = identity.ensureHost({ name: hostName });
  if (host.isErr()) {
    return host;
  }
  const owned = getOwnedRexWorkspace(identity, host.value.id);
  const recorded = owned.isOk()
    ? owned.value.server
    : discoverLocalRexServer(config.rexServer, env);
  const named = isLocalUnixRexServer(rexServer) ? rexServer : undefined;
  const server = rexServer === undefined ? recorded : named;
  if (server === undefined) {
    return Result.ok(null);
  }
  const ensured = await executeTrail(
    runtimeWorkspaceEnsure,
    { name: hostName, server, ...(tuiTab === undefined ? {} : { tuiTab }) },
    {
      ctx: { env, permit: localOperatorPermit('dispatch-cli') },
      resources: { [identityStoreResource.id]: identity },
    }
  );
  if (ensured.isErr()) {
    return Result.err(
      ensured.error instanceof TrailsError
        ? ensured.error
        : internalError('Could not ensure the Rex workspace', ensured.error)
    );
  }
  return Result.ok(ensuredWorkspaceSchema.parse(ensured.value));
};
