import { isAbsolute } from 'node:path';

import * as Trails from '@ontrails/core';
import { connectStdio, createServer } from '@ontrails/mcp';
import type { Topo } from '@ontrails/core';
import type { CreateServerOptions } from '@ontrails/mcp';

import { startClaudeChannelBridge } from '../providers/claude-channel.js';
import type { ClaudeChannelBridge } from '../providers/claude-channel.js';
import type {
  ClaudeChannelDeliveryRequest,
  ClaudeChannelMetadata,
} from '../providers/claude-channel-protocol.js';
import type { BoundActor } from '../services/actor.js';

export const CLAUDE_CHANNEL_DEVELOPMENT_NOTICE =
  'Experimental actor-bound Dispatch channel for explicitly enabled Claude Code development sessions. Incoming channel acceptance is not a message acknowledgement; use the scoped inbox tools to read, acknowledge, reply, or send. This is not a production-approved Claude plugin.';

type ClaudeMcpServer = ReturnType<typeof createServer>;

export type ClaudeChannelNotification = Readonly<{
  method: 'notifications/claude/channel';
  params: Readonly<{
    content: string;
    meta: Readonly<{
      delivery_id: string;
      native_session_id: string;
      owner_generation: string;
      owner_id: string;
    }>;
  }>;
}>;

export type ClaudeChannelSocketEnvironment = Readonly<{
  socketPath: string;
}>;

export type ClaudeChannelSurfaceOptions = Readonly<{
  actor: BoundActor;
  authorizeActor: () => boolean;
  authorizeDelivery: (delivery: ClaudeChannelDeliveryRequest) => boolean;
  socketPath: string;
}> &
  Pick<CreateServerOptions, 'createContext' | 'include' | 'resources'>;

export type ClaudeChannelSurfaceDependencies = Readonly<{
  connect?: (
    factory: () => ClaudeMcpServer
  ) => Promise<{ close: () => Promise<void> }>;
  notify?: (
    server: ClaudeMcpServer,
    event: ClaudeChannelNotification
  ) => Promise<void>;
}>;

export type ClaudeChannelSurfaceErrorKind =
  | 'bridge_unavailable'
  | 'invalid_environment'
  | 'stdio_unavailable'
  | 'socket_conflict'
  | 'surface_unavailable'
  | 'unauthorized_owner';

export class ClaudeChannelSurfaceError extends Error {
  readonly kind: ClaudeChannelSurfaceErrorKind;

  constructor(kind: ClaudeChannelSurfaceErrorKind) {
    super(`Claude channel surface ${kind}`);
    this.name = 'ClaudeChannelSurfaceError';
    this.kind = kind;
  }
}

export type ClaudeChannelSurface = Readonly<{
  connect: () => Promise<Trails.Result<void, ClaudeChannelSurfaceError>>;
  server: ClaudeMcpServer;
  socketPath: string;
  stop: () => Promise<Trails.Result<void, ClaudeChannelSurfaceError>>;
}>;

const notification = (
  content: string,
  metadata: ClaudeChannelMetadata
): ClaudeChannelNotification => ({
  method: 'notifications/claude/channel',
  params: {
    content,
    meta: {
      delivery_id: metadata.deliveryId,
      native_session_id: metadata.nativeSessionId,
      owner_generation: String(metadata.ownerGeneration),
      owner_id: metadata.ownerId,
    },
  },
});

const defaultNotify = (
  server: ClaudeMcpServer,
  event: ClaudeChannelNotification
): Promise<void> => server.notification(event);

const createMcpServer = (
  graph: Topo,
  options: ClaudeChannelSurfaceOptions
): ClaudeMcpServer =>
  createServer(graph, {
    description: CLAUDE_CHANNEL_DEVELOPMENT_NOTICE,
    include: options.include,
    ...(options.createContext === undefined
      ? {}
      : { createContext: options.createContext }),
    ...(options.resources === undefined
      ? {}
      : { resources: options.resources }),
  });

const surfaceResult = (
  createInstance: () => ClaudeMcpServer,
  bridge: ClaudeChannelBridge,
  connect: NonNullable<ClaudeChannelSurfaceDependencies['connect']>,
  state: { server: ClaudeMcpServer; ready: boolean }
): ClaudeChannelSurface => {
  let connected = false;
  let pendingServer: ClaudeMcpServer | undefined = state.server;
  let connection: { close: () => Promise<void> } | undefined;
  let stopping: Promise<Trails.Result<void, ClaudeChannelSurfaceError>> | null =
    null;
  const stop = (): Promise<Trails.Result<void, ClaudeChannelSurfaceError>> => {
    if (stopping !== null) {
      return stopping;
    }
    state.ready = false;
    const completion =
      Promise.withResolvers<Trails.Result<void, ClaudeChannelSurfaceError>>();
    stopping = completion.promise;
    void (async () => {
      try {
        await (connection ?? state.server).close();
      } catch {
        // Continue with the owned UDS cleanup even if stdio close fails.
      }
      const stopped = await bridge.stop();
      completion.resolve(
        stopped.isErr()
          ? Trails.Result.err(
              new ClaudeChannelSurfaceError('bridge_unavailable')
            )
          : Trails.Result.ok()
      );
    })();
    return stopping;
  };
  const factory = (): ClaudeMcpServer => {
    const server = pendingServer ?? createInstance();
    pendingServer = undefined;
    const markReady = () => {
      if (stopping !== null) {
        return;
      }
      state.server = server;
      state.ready = true;
    };
    server.oninitialized = markReady;
    const connectTransport = server.connect.bind(server);
    server.connect = async (transport) => {
      await connectTransport(transport);
      const receive = transport.onmessage;
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- The SDK transport exposes a callback, not an EventTarget.
      transport.onmessage = (message, extra) => {
        // Modern stdio pins the discovery instance before dispatching
        // tools/list. Discovery alone does not establish readiness.
        if (
          'id' in message &&
          'method' in message &&
          message.method === 'tools/list' &&
          server.getNegotiatedProtocolVersion() === '2026-07-28'
        ) {
          markReady();
        }
        receive?.(message, extra);
      };
    };
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK lifecycle callback property.
    server.onclose = () => {
      if (state.ready && state.server === server) {
        state.ready = false;
        void stop();
      }
    };
    return server;
  };
  return {
    connect: async () => {
      if (connected) {
        return Trails.Result.ok();
      }
      try {
        connection = await connect(factory);
        connected = true;
        return Trails.Result.ok();
      } catch {
        state.ready = false;
        return Trails.Result.err(
          new ClaudeChannelSurfaceError('stdio_unavailable')
        );
      }
    },
    get server() {
      return state.server;
    },
    socketPath: bridge.socketPath,
    stop,
  };
};

export const createClaudeChannelSurface = (
  graph: Topo,
  options: ClaudeChannelSurfaceOptions,
  dependencies: ClaudeChannelSurfaceDependencies = {}
): Trails.Result<ClaudeChannelSurface, ClaudeChannelSurfaceError> => {
  if (
    options.actor.provider !== 'claude' ||
    options.actor.profileKey !== 'default'
  ) {
    return Trails.Result.err(
      new ClaudeChannelSurfaceError('unauthorized_owner')
    );
  }
  try {
    if (!options.authorizeActor()) {
      return Trails.Result.err(
        new ClaudeChannelSurfaceError('unauthorized_owner')
      );
    }
  } catch {
    return Trails.Result.err(
      new ClaudeChannelSurfaceError('unauthorized_owner')
    );
  }
  let server: ClaudeMcpServer;
  try {
    server = createMcpServer(graph, options);
    server.registerCapabilities({
      experimental: { 'claude/channel': {} },
    });
  } catch {
    return Trails.Result.err(
      new ClaudeChannelSurfaceError('surface_unavailable')
    );
  }

  const state = { ready: false, server };
  const factory = (): ClaudeMcpServer => {
    const instance = createMcpServer(graph, options);
    instance.registerCapabilities({ experimental: { 'claude/channel': {} } });
    return instance;
  };
  const notify = dependencies.notify ?? defaultNotify;
  const bridge = startClaudeChannelBridge({
    authorizeDelivery: options.authorizeDelivery,
    isReady: () => {
      if (!state.ready) {
        return false;
      }
      try {
        return options.authorizeActor();
      } catch {
        return false;
      }
    },
    nativeSessionId: options.actor.nativeConversationId,
    notify: (content, metadata) =>
      notify(state.server, notification(content, metadata)),
    ownerGeneration: options.actor.generation,
    ownerId: options.actor.actorId,
    socketPath: options.socketPath,
  });
  if (bridge.isErr()) {
    return Trails.Result.err(
      new ClaudeChannelSurfaceError(
        bridge.error.code === 'socket_conflict'
          ? 'socket_conflict'
          : 'bridge_unavailable'
      )
    );
  }
  return Trails.Result.ok(
    surfaceResult(
      factory,
      bridge.value,
      dependencies.connect ?? connectStdio,
      state
    )
  );
};

export const readClaudeChannelSocketEnvironment = (
  env: Readonly<Record<string, string | undefined>>
): Trails.Result<ClaudeChannelSocketEnvironment, ClaudeChannelSurfaceError> => {
  const socketPath = env.DISPATCH_CLAUDE_CHANNEL_SOCKET;
  return socketPath !== undefined && isAbsolute(socketPath)
    ? Trails.Result.ok({ socketPath })
    : Trails.Result.err(new ClaudeChannelSurfaceError('invalid_environment'));
};
