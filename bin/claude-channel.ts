#!/usr/bin/env bun

import {
  createClaudeChannelSurface,
  readClaudeChannelSocketEnvironment,
} from '../src/channel/claude.js';
import type { ClaudeChannelSurface } from '../src/channel/claude.js';
import { createClaudeLifecycleChannelShim } from '../src/channel/lifecycle-channel.js';
import {
  createRemoteClaudeLifecycleChannel,
  parseClaudeChannelArgs,
  resolveClaudeChannelMode,
} from '../src/channel/remote-lifecycle-channel.js';
import { defaultHookStateDir } from '../src/daemon/worker-daemon.js';
import { authorizeClaudeChannelDelivery } from '../src/delivery/claude-channel-authorization.js';
import { actorMessagingApp, createActorMcpBoundary } from '../src/mcp-actor.js';
import { ActorService } from '../src/services/actor.js';
import { identityStoreResource } from '../src/services/identity.js';
import { createInboxServices } from '../src/services/inbox.js';

const printChannelUsage = (): void => {
  process.stdout.write(
    `${[
      'Usage: dispatch channel [options]',
      '',
      'Run the Claude Code stdio lifecycle channel (local or remote Streamable HTTP MCP).',
      '',
      'Options:',
      '  --lifecycle               Run in lifecycle channel mode (default via `dispatch channel`)',
      '  --observe-only            Run lifecycle channel in observe-only mode',
      '  --remote <url>            Stream lifecycle events from a remote Dispatch HTTP MCP URL',
      '  --token <token>           Bearer token for remote MCP (prefer DISPATCH_REMOTE_TOKEN or config.json)',
      '  --allow-plaintext-remote  Allow plaintext http:// on non-loopback remote URLs',
      '  --local                   Force local lifecycle mode even if remoteUrl is configured',
      '  --actor                   Run the legacy actor-bound UDS channel surface',
      '  -h, --help                Show this help',
    ].join('\n')}\n`
  );
};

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

const runLocalLifecycleChannel = async (
  observeOnly: boolean
): Promise<void> => {
  const cwd = process.cwd();
  const opened = await identityStoreResource.create({
    config: undefined,
    cwd,
    env: process.env,
    workspaceRoot: cwd,
  });
  if (opened.isErr()) {
    process.stderr.write('Claude lifecycle channel store is unavailable.\n');
    process.exitCode = 1;
    return;
  }
  const identityStore = opened.value;
  try {
    const host = identityStore
      .ensureHost({
        name:
          process.env.DISPATCH_HOST_NAME ??
          process.env.DISPATCH_STATION_NAME ??
          'local',
      })
      .unwrap();
    const shim = createClaudeLifecycleChannelShim({
      hookStateDir: defaultHookStateDir(process.env),
      hostId: host.id,
      identity: identityStore,
      observeOnly,
    });
    const shutdown = shutdownRequested();
    const connected = await shim.connect();
    if (connected.isErr()) {
      process.stderr.write(
        'Claude lifecycle channel could not connect over stdio.\n'
      );
      process.exitCode = 1;
      await shim.stop();
      return;
    }
    await shim.daemon.runTick();
    await shutdown;
    await shim.stop();
  } finally {
    await identityStoreResource.dispose?.(identityStore);
  }
};

const runRemoteLifecycleChannel = async (options: {
  allowPlaintextRemote: boolean;
  bearerToken: string;
  observeOnly: boolean;
  remoteUrl: string;
}): Promise<void> => {
  const created = createRemoteClaudeLifecycleChannel({
    allowPlaintextRemote: options.allowPlaintextRemote,
    bearerToken: options.bearerToken,
    observeOnly: options.observeOnly,
    remoteUrl: options.remoteUrl,
  });
  if (created.isErr()) {
    process.stderr.write(`${created.error.message}\n`);
    process.exitCode = 1;
    return;
  }
  const channel = created.value;
  const shutdown = shutdownRequested();
  const connected = await channel.connect();
  if (connected.isErr()) {
    process.stderr.write(`${connected.error.message}\n`);
    process.exitCode = 1;
    await channel.stop();
    return;
  }
  await shutdown;
  await channel.stop();
};

const runActorChannel = async (): Promise<void> => {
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

const main = async (): Promise<void> => {
  const parsed = parseClaudeChannelArgs(process.argv.slice(2));
  if ('help' in parsed) {
    printChannelUsage();
    return;
  }
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    printChannelUsage();
    process.exitCode = 1;
    return;
  }
  const resolved = resolveClaudeChannelMode(parsed, process.env);
  if (resolved.isErr()) {
    process.stderr.write(`${resolved.error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (resolved.value.mode === 'remote_lifecycle') {
    await runRemoteLifecycleChannel(resolved.value);
    return;
  }
  if (resolved.value.mode === 'local_lifecycle') {
    await runLocalLifecycleChannel(resolved.value.observeOnly);
    return;
  }
  await runActorChannel();
};

await main();
