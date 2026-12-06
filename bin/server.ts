#!/usr/bin/env bun

import { lstatSync } from 'node:fs';

import { invocationId } from '../src/hosted/gateway.js';
import { hostedSocketPath, startDispatchServer } from '../src/hosted/server.js';
import { identityStoreResource } from '../src/services/identity.js';
import { validateIdentityId } from '../src/store/identity/ids.js';

const [command, id, ...rest] = process.argv.slice(2);
const {
  DISPATCH_HOSTED_GATEWAY: gateway,
  DISPATCH_HOSTED_STATE_DIR: directory,
  DISPATCH_HOSTED_STATION_ID: station,
  DISPATCH_HOSTED_STATION_TOKEN: token,
} = process.env;

try {
  if (!directory || rest.length > 0) {
    throw new Error(
      'Set DISPATCH_HOSTED_STATE_DIR and use serve, status, or approve <invocation-id>'
    );
  }
  if (command === 'serve' && id === undefined) {
    if (!gateway || !token) {
      throw new Error(
        'Set DISPATCH_HOSTED_GATEWAY and DISPATCH_HOSTED_STATION_TOKEN'
      );
    }
    process.umask(0o077);
    if (station !== undefined) {
      if (validateIdentityId(station, 'st').isErr()) {
        throw new Error(
          'DISPATCH_HOSTED_STATION_ID must be a canonical station ID'
        );
      }
      const cwd = process.cwd();
      const opened = await identityStoreResource.create({
        config: undefined,
        cwd,
        env: process.env,
        workspaceRoot: cwd,
      });
      const identity = opened.unwrap();
      try {
        if (!identity.hasStation(station)) {
          throw new Error('The hosted station is not enrolled on this machine');
        }
      } finally {
        identity.close();
      }
    }
    const server = await startDispatchServer(
      directory,
      gateway,
      token,
      station
    );
    const shutdown = Promise.withResolvers<null>();
    process.once('SIGINT', () => shutdown.resolve(null));
    process.once('SIGTERM', () => shutdown.resolve(null));
    await shutdown.promise;
    await server.stop();
  } else if (
    (command === 'status' && id === undefined) ||
    (command === 'approve' && invocationId.safeParse(id).success)
  ) {
    const unix = hostedSocketPath(directory);
    const stats = lstatSync(unix);
    if (
      !stats.isSocket() ||
      stats.uid !== process.getuid?.() ||
      stats.mode % 0o1000 !== 0o600
    ) {
      throw new Error('The Dispatch socket is not private');
    }
    const path = command === 'approve' ? `/approve/${id}` : '/status';
    const response = await fetch(`http://localhost${path}`, {
      method: command === 'approve' ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      unix,
    });
    process.stdout.write(`${await response.text()}\n`);
    process.exitCode = response.ok ? 0 : 1;
  } else {
    throw new Error('Use serve, status, or approve <invocation-id>');
  }
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Dispatch server failed'}\n`
  );
  process.exitCode = 1;
}
