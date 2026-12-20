import * as Trails from '@ontrails/core';
import { connectStdio, createServer } from '@ontrails/mcp';

import * as appModule from '../app.js';
import { startWorkerDaemon } from '../daemon/worker-daemon.js';
import type {
  DispatchLifecycleEvent,
  WorkerDaemonHandle,
} from '../daemon/worker-daemon.js';
import { mcpTrailAllowlist } from '../mcp-boundary.js';
import { identityStoreResource } from '../services/identity.js';
import type { IdentityStore } from '../store/identity/store.js';
import { localOperatorPermit } from '../permits.js';

export const CLAUDE_LIFECYCLE_CHANNEL_INSTRUCTIONS =
  'Opt-in local Dispatch Next lifecycle channel for interactive Claude Code sessions enabled with --dangerously-load-development-channels. Emits notifications/claude/channel wakes for Dispatch worker transitions; use Dispatch MCP tools or event.wait to inspect and act on workers.';

export const CLAUDE_LIFECYCLE_CHANNEL_OBSERVE_ONLY_INSTRUCTIONS =
  'Opt-in observe-only Dispatch Next lifecycle channel for interactive Claude Code sessions enabled with --dangerously-load-development-channels. Emits read-only notifications/claude/channel wakes for Dispatch worker transitions without mutating worker state or delivering messages.';

export type ClaudeLifecycleChannelNotification = Readonly<{
  method: 'notifications/claude/channel';
  params: Readonly<{
    content: string;
    meta: Readonly<{
      block_id: string;
      conversation_id: string;
      correlation_id: string;
      event_id: string;
      kind: string;
      provider: string;
      host_id: string;
    }>;
  }>;
}>;

export const formatLifecycleChannelNotification = (
  event: DispatchLifecycleEvent
): ClaudeLifecycleChannelNotification => {
  const actor = event.conversationId ?? event.blockId ?? 'worker';
  const summary = `Dispatch lifecycle event ${event.kind} for ${actor} (host ${event.hostId})`;
  return {
    method: 'notifications/claude/channel',
    params: {
      content: summary,
      meta: {
        block_id: event.blockId ?? '',
        conversation_id: event.conversationId ?? '',
        correlation_id: event.correlationId ?? '',
        event_id: event.eventId,
        host_id: event.hostId,
        kind: event.kind,
        provider: event.provider ?? '',
      },
    },
  };
};

type LifecycleMcpServer = ReturnType<typeof createServer>;

export type ClaudeLifecycleChannelShimOptions = Readonly<{
  connect?: (
    factory: () => LifecycleMcpServer
  ) => Promise<{ close: () => Promise<void> }>;
  hookStateDir?: string;
  identity: IdentityStore;
  notify?: (
    server: LifecycleMcpServer,
    payload: ClaudeLifecycleChannelNotification
  ) => Promise<void>;
  observeOnly?: boolean;
  pollIntervalMs?: number;
  startRexEventStream?: boolean;
  hostId: string;
}>;

export interface ClaudeLifecycleChannelShim {
  readonly daemon: WorkerDaemonHandle;
  readonly observeOnly: boolean;
  connect(): Promise<Trails.Result<void, Trails.TrailsError>>;
  emitEvent(event: DispatchLifecycleEvent): Promise<void>;
  stop(): Promise<void>;
}

const defaultNotify = async (
  server: LifecycleMcpServer,
  payload: ClaudeLifecycleChannelNotification
): Promise<void> => {
  await server.notification({
    method: payload.method,
    params: payload.params,
  });
};

/**
 * Opt-in local Claude Code stdio channel shim (`notifications/claude/channel`)
 * that subscribes to Dispatch worker daemon lifecycle transitions and wakes
 * interactive Claude Code sessions started with
 * `--dangerously-load-development-channels`.
 */
export const createClaudeLifecycleChannelShim = (
  options: ClaudeLifecycleChannelShimOptions
): ClaudeLifecycleChannelShim => {
  const observeOnly = options.observeOnly === true;
  const notify = options.notify ?? defaultNotify;
  const connectFn =
    options.connect ??
    (async (factory: () => LifecycleMcpServer) => await connectStdio(factory));

  let server: LifecycleMcpServer | null = null;
  let connection: { close: () => Promise<void> } | null = null;

  const emitEvent = async (event: DispatchLifecycleEvent): Promise<void> => {
    if (server === null) {
      return;
    }
    const payload = formatLifecycleChannelNotification(event);
    try {
      await notify(server, payload);
    } catch {
      // Fail-open channel wake so daemon loop continues cleanly.
    }
  };

  const daemon = startWorkerDaemon({
    hookStateDir: options.hookStateDir,
    hostId: options.hostId,
    identity: options.identity,
    observeOnly: true,
    onLifecycleEvent: emitEvent,
    pollIntervalMs: options.pollIntervalMs ?? 500,
    startRexEventStream: options.startRexEventStream ?? false,
  });

  const connect = async (): Promise<
    Trails.Result<void, Trails.TrailsError>
  > => {
    try {
      connection = await connectFn(() => {
        const instance = createServer(appModule.app, {
          createContext: () =>
            Trails.createTrailContext({
              permit: localOperatorPermit('dispatch-lifecycle-channel'),
            }),
          description: observeOnly
            ? CLAUDE_LIFECYCLE_CHANNEL_OBSERVE_ONLY_INSTRUCTIONS
            : CLAUDE_LIFECYCLE_CHANNEL_INSTRUCTIONS,
          include: [...mcpTrailAllowlist, 'event.wait'],
          resources: {
            [identityStoreResource.id]: options.identity,
          },
        });
        instance.registerCapabilities({
          experimental: {
            'claude/channel': {},
          },
        });
        const connectTransport = instance.connect.bind(instance);
        instance.connect = async (transport) => {
          await connectTransport(transport);
          instance.removeRequestHandler('server/discover');
        };
        server = instance;
        return instance;
      });
      return Trails.Result.ok();
    } catch (error) {
      return Trails.Result.err(
        new Trails.InternalError(
          'Could not connect Claude lifecycle channel over stdio',
          { cause: error instanceof Error ? error : undefined }
        )
      );
    }
  };

  const stop = async (): Promise<void> => {
    await daemon.stop();
    if (connection !== null) {
      await connection.close();
      connection = null;
    }
    server = null;
  };

  return { connect, daemon, emitEvent, observeOnly, stop };
};
