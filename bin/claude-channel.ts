#!/usr/bin/env bun

import {
  createClaudeChannelSurface,
  readClaudeChannelSocketEnvironment,
} from '../src/channel/claude.js';
import { authorizeClaudeChannelDelivery } from '../src/delivery/claude-channel-authorization.js';
import { actorMessagingApp, createActorMcpBoundary } from '../src/mcp-actor.js';
import { ActorService } from '../src/services/actor.js';
import { identityStoreResource } from '../src/services/identity.js';
import { createInboxServices } from '../src/services/inbox.js';
import type { ClaudeChannelSurface } from '../src/channel/claude.js';

const shutdownRequested = (): Promise<null> => {
  if (process.stdin.readableEnded || process.stdin.destroyed) {
    return Promise.resolve(null);
  }
  const requested = Promise.withResolvers<null>();
  process.stdin.once('end', () => requested.resolve(null));
  process.stdin.once('close', () => requested.resolve(null));
  process.once('SIGINT', () => requested.resolve(null));
  process.once('SIGTERM', () => requested.resolve(null));
  return requested.promise;
};

const main = async (): Promise<void> => {
  const boundary = createActorMcpBoundary(process.env);
  const socket = readClaudeChannelSocketEnvironment(process.env);
  if (
    boundary.isErr() ||
    socket.isErr() ||
    boundary.value.actor.provider !== 'claude' ||
    boundary.value.actor.profileKey !== 'default'
  ) {
    process.stderr.write('Claude channel environment is invalid.\n');
    process.exitCode = 1;
    return;
  }
  const cwd = process.cwd();
  const opened = await identityStoreResource.create({
    config: undefined,
    cwd,
    env: process.env,
    workspaceRoot: cwd,
  });
  if (opened.isErr()) {
    process.stderr.write('Claude channel identity store is unavailable.\n');
    process.exitCode = 1;
    return;
  }
  const identityStore = opened.value;
  const actorService = new ActorService(identityStore);
  let surface: ClaudeChannelSurface | undefined;
  try {
    const services = createInboxServices(identityStore);
    if (services.isErr()) {
      process.stderr.write('Claude channel inbox store is unavailable.\n');
      process.exitCode = 1;
      return;
    }
    const authorized = actorService.authorizeBoundActor(boundary.value.actor);
    if (authorized.isErr()) {
      process.stderr.write('Claude channel actor is stale or unauthorized.\n');
      process.exitCode = 1;
      return;
    }
    const created = createClaudeChannelSurface(actorMessagingApp, {
      actor: boundary.value.actor,
      authorizeActor: () =>
        actorService.authorizeBoundActor(boundary.value.actor).isOk(),
      authorizeDelivery: (delivery) =>
        authorizeClaudeChannelDelivery(services.value.inboxStore, delivery),
      createContext: boundary.value.createContext,
      include: boundary.value.include,
      resources: { [identityStoreResource.id]: identityStore },
      socketPath: socket.value.socketPath,
    });
    if (created.isErr()) {
      process.stderr.write(
        created.error.kind === 'socket_conflict'
          ? 'Claude channel socket path already exists. After an unclean exit, configure a fresh private socket path for this owner generation; do not delete an unverified path.\n'
          : 'Claude channel could not start.\n'
      );
      process.exitCode = 1;
      return;
    }
    surface = created.value;
    const shutdown = shutdownRequested();
    const connected = await surface.connect();
    if (connected.isErr()) {
      process.stderr.write('Claude channel could not connect over stdio.\n');
      process.exitCode = 1;
      return;
    }
    await shutdown;
  } finally {
    if (surface !== undefined) {
      const stopped = await surface.stop();
      if (stopped.isErr()) {
        process.stderr.write('Claude channel cleanup failed.\n');
        process.exitCode = 1;
      }
    }
    await identityStoreResource.dispose?.(identityStore);
  }
};

await main();
