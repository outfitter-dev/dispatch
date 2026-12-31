import type { HostedCorrespondenceEnvelope } from './correspondence-types.js';
import type { createHostGateway } from './host-gateway.js';
import type { HostAdmission } from './host-queue.js';
import { hostDeadline, reconnectDelay } from './host-liveness.js';
import {
  HOST_PING_MS,
  HOST_WIRE_LIMIT,
  hostServerFrameSchema,
} from './host-wire.js';
import type { HostClientFrame } from './host-wire.js';

const HostWebSocket = WebSocket as unknown as new (
  url: URL,
  options: Bun.WebSocketOptions
) => WebSocket;

/** The local consumer commits a durable outcome before this client emits its transport ACK. */
export const startCorrespondenceHost = (options: {
  gateway: Pick<
    ReturnType<typeof createHostGateway>,
    'bindLease' | 'socketUrl' | 'token'
  >;
  ingressEnabled?: () => boolean;
  local: {
    admit: (envelope: HostedCorrespondenceEnvelope) => Promise<HostAdmission>;
    flush: () => Promise<void>;
    reconcile?: (
      operationId: string,
      digest: string
    ) => Promise<HostAdmission | null>;
  };
  now?: () => number;
  /** Publish the current directory under the lease before pending deliveries begin. */
  publish: () => Promise<void>;
  /** Ask once for every operation again, after the gateway was restored. */
  replay?: boolean;
}) => {
  const clock = options.now ?? Date.now;
  const initial = Promise.withResolvers<null>();
  let stopped = false;
  let replay = options.replay === true;
  let state: 'connecting' | 'connected' | 'unavailable' | 'held' | 'stopped' =
    'connecting';
  let socket: { ws: WebSocket; finish: (hold: boolean) => void } | undefined;
  let generation: number | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let deadline = 0;
  let nextPing = 0;
  let nextPublication = 0;
  let refreshing: Promise<void> | undefined;
  let lastSeenAt: number | null = null;
  let nextAttemptAt: number | null = null;
  let processing = Promise.resolve();
  let flushing: Promise<void> | undefined;
  const current = (ws: WebSocket) => !stopped && ws === socket?.ws;
  const disconnect = (ws: WebSocket, hold: boolean) => {
    if (!current(ws)) {
      return;
    }
    socket?.finish(hold);
    ws.close(hold ? 1008 : 1011, 'Host unavailable');
  };
  // A suspended machine can resume between a queued frame and the timer.
  const live = (ws: WebSocket) => {
    if (!current(ws)) {
      return false;
    }
    if (options.ingressEnabled?.() === false) {
      disconnect(ws, true);
      return false;
    }
    if (clock() < deadline) {
      return true;
    }
    disconnect(ws, false);
    return false;
  };
  const publish = async (ws: WebSocket) => {
    if (!live(ws)) {
      return;
    }
    try {
      await options.publish();
      if (live(ws)) {
        nextPublication = clock() + 60_000;
      }
    } catch (error) {
      disconnect(
        ws,
        error instanceof SyntaxError ||
          (error instanceof Error &&
            [
              'host_unavailable',
              'host_request_rejected',
              'directory_ack_mismatch',
              'empty_request',
              'request_too_large',
            ].includes(error.message))
      );
    }
  };
  const send = (ws: WebSocket, frame: HostClientFrame) => {
    if (!live(ws) || ws.readyState !== 1) {
      return;
    }
    const encoded = JSON.stringify(frame);
    if (encoded.length > HOST_WIRE_LIMIT) {
      throw new Error('frame_too_large');
    }
    ws.send(encoded);
  };
  const flush = () => {
    const ws = socket?.ws;
    if (!ws || state !== 'connected' || flushing || !live(ws)) {
      return;
    }
    flushing = (async () => {
      try {
        await options.local.flush();
      } catch (error) {
        disconnect(
          ws,
          error instanceof Error && error.message === 'host_unavailable'
        );
      } finally {
        flushing = undefined;
      }
    })();
  };
  const handle = async (ws: WebSocket, data: unknown) => {
    if (!live(ws)) {
      return;
    }
    if (typeof data !== 'string' || data.length > HOST_WIRE_LIMIT) {
      disconnect(ws, true);
      return;
    }
    const parsed = hostServerFrameSchema.safeParse(JSON.parse(data));
    if (!parsed.success) {
      disconnect(ws, true);
      return;
    }
    const frame = parsed.data;
    if (frame.type === 'welcome') {
      if (generation !== undefined) {
        disconnect(ws, true);
        return;
      }
      ({ generation } = frame);
      options.gateway.bindLease({ isLive: () => live(ws), token: frame.lease });
      await refreshing;
      await publish(ws);
      send(ws, { generation: frame.generation, type: 'ready', version: 2 });
      return;
    }
    if (frame.generation !== generation) {
      disconnect(ws, true);
      return;
    }
    if (frame.type === 'pong') {
      const first = state === 'connecting';
      lastSeenAt = clock();
      deadline = hostDeadline('connected', lastSeenAt);
      nextPing = lastSeenAt + HOST_PING_MS;
      state = 'connected';
      if (first) {
        initial.resolve(null);
        replay = false;
        flush();
      } else {
        // A cycle of welcome then immediate disconnect must still back off.
        failures = 0;
      }
      return;
    }
    if (state !== 'connected') {
      disconnect(ws, true);
      return;
    }
    if (frame.type === 'acknowledged') {
      flush();
      return;
    }
    const admission =
      frame.type === 'delivery'
        ? await options.local.admit(frame.envelope)
        : ((await options.local.reconcile?.(frame.operationId, frame.digest)) ??
          null);
    send(ws, {
      admission,
      generation: frame.generation,
      operationId:
        frame.type === 'delivery'
          ? frame.envelope.receipt.id
          : frame.operationId,
      sequence: frame.sequence,
      type: 'admitted',
      version: 2,
    });
  };
  const connect = () => {
    if (stopped) {
      return;
    }
    if (options.ingressEnabled?.() === false) {
      state = 'held';
      nextAttemptAt = null;
      initial.resolve(null);
      return;
    }
    state = 'connecting';
    deadline = hostDeadline('connecting', clock());
    nextAttemptAt = null;
    const ws = new HostWebSocket(options.gateway.socketUrl, {
      headers: { authorization: `Bearer ${options.gateway.token}` },
    });
    const finish = (hold: boolean) => {
      if (!current(ws)) {
        return;
      }
      options.gateway.bindLease(null);
      socket = undefined;
      generation = undefined;
      state = hold ? 'held' : 'unavailable';
      initial.resolve(null);
      if (!hold) {
        const delay = reconnectDelay(failures);
        failures += 1;
        nextAttemptAt = clock() + delay;
        retry = setTimeout(connect, delay);
      }
    };
    socket = { finish, ws };
    ws.addEventListener('open', () =>
      send(ws, { ...(replay ? { replay } : {}), type: 'resume', version: 2 })
    );
    ws.addEventListener('message', (event) => {
      const previous = processing;
      processing = (async () => {
        await previous;
        try {
          await handle(ws, event.data);
        } catch (error) {
          disconnect(
            ws,
            error instanceof SyntaxError ||
              (error instanceof Error && error.message === 'host_unavailable')
          );
        }
      })();
    });
    ws.addEventListener('close', (event) => finish(event.code === 1008));
  };
  connect();
  const tick = setInterval(() => {
    const ws = socket?.ws;
    if (!ws || !live(ws)) {
      return;
    }
    const now = clock();
    if (state === 'connected' && generation !== undefined && now >= nextPing) {
      nextPing = now + HOST_PING_MS;
      send(ws, { generation, type: 'ping', version: 2 });
    }
    if (state === 'connected' && now >= nextPublication && !refreshing) {
      refreshing = (async () => {
        try {
          await publish(ws);
        } finally {
          refreshing = undefined;
        }
      })();
    }
    flush();
  }, 500);
  return {
    initial: initial.promise,
    status: () => ({ generation, lastSeenAt, nextAttemptAt, state }),
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      initial.resolve(null);
      state = 'stopped';
      clearTimeout(retry);
      clearInterval(tick);
      options.gateway.bindLease(null);
      socket?.ws.close(1000, 'Host stopped');
      await processing;
      await refreshing;
      await flushing;
    },
  };
};
