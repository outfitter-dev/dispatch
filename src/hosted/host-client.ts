import type { HostedCorrespondenceEnvelope } from './correspondence-types.js';
import type { createHostGateway } from './host-gateway.js';
import type { HostAdmission } from './host-queue.js';
import { HOST_WIRE_LIMIT, hostServerFrameSchema } from './host-wire.js';
import type { HostClientFrame } from './host-wire.js';

const HostWebSocket = WebSocket as unknown as new (
  url: URL,
  options: Bun.WebSocketOptions
) => WebSocket;

/** The local consumer commits a durable outcome before this client emits its transport ACK. */
export const startCorrespondenceHost = (options: {
  gateway: ReturnType<typeof createHostGateway>;
  local: {
    admit: (envelope: HostedCorrespondenceEnvelope) => Promise<HostAdmission>;
    flush: () => Promise<void>;
    reconcile?: (
      operationId: string,
      digest: string
    ) => Promise<HostAdmission | null>;
  };
  /** Ask once for every operation again, after the gateway was restored. */
  replay?: boolean;
}) => {
  let stopped = false;
  let replay = options.replay === true;
  let state = 'connecting';
  let socket: WebSocket | undefined;
  let generation: number | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let processing = Promise.resolve();
  let flushing: Promise<void> | undefined;
  const send = (current: WebSocket, frame: HostClientFrame) => {
    if (stopped || current !== socket || current.readyState !== 1) {
      return;
    }
    const encoded = JSON.stringify(frame);
    if (encoded.length > HOST_WIRE_LIMIT) {
      throw new Error('frame_too_large');
    }
    current.send(encoded);
  };
  const flush = () => {
    if (stopped || state !== 'connected' || flushing) {
      return;
    }
    flushing = (async () => {
      try {
        await options.local.flush();
      } catch (error) {
        socket?.close(
          error instanceof Error && error.message === 'host_unavailable'
            ? 1008
            : 1011,
          'Result upload unavailable'
        );
      } finally {
        flushing = undefined;
      }
    })();
  };
  const connect = () => {
    if (stopped) {
      return;
    }
    generation = undefined;
    const current = new HostWebSocket(options.gateway.socketUrl, {
      headers: { authorization: `Bearer ${options.gateway.token}` },
    });
    socket = current;
    current.addEventListener('open', () =>
      send(current, {
        ...(replay ? { replay } : {}),
        type: 'resume',
        version: 1,
      })
    );
    current.addEventListener('message', (event) => {
      const previous = processing;
      processing = (async () => {
        await previous;
        try {
          if (stopped || current !== socket) {
            return;
          }
          if (
            typeof event.data !== 'string' ||
            event.data.length > HOST_WIRE_LIMIT
          ) {
            current.close(1008, 'Invalid frame');
            return;
          }
          const parsed = hostServerFrameSchema.safeParse(
            JSON.parse(event.data)
          );
          if (!parsed.success) {
            current.close(1008, 'Invalid frame');
            return;
          }
          const frame = parsed.data;
          if (frame.type === 'welcome') {
            if (generation !== undefined) {
              current.close(1008, 'Invalid generation');
              return;
            }
            ({ generation } = frame);
            state = 'connected';
            replay = false;
            flush();
            return;
          }
          if (frame.generation !== generation) {
            current.close(1008, 'Stale frame');
            return;
          }
          if (frame.type === 'delivery' || frame.type === 'reconcile') {
            const admission =
              frame.type === 'delivery'
                ? await options.local.admit(frame.envelope)
                : ((await options.local.reconcile?.(
                    frame.operationId,
                    frame.digest
                  )) ?? null);
            send(current, {
              admission,
              generation: frame.generation,
              operationId:
                frame.type === 'delivery'
                  ? frame.envelope.receipt.id
                  : frame.operationId,
              sequence: frame.sequence,
              type: 'admitted',
              version: 1,
            });
          } else {
            flush();
          }
        } catch (error) {
          current.close(
            error instanceof SyntaxError ||
              (error instanceof Error && error.message === 'host_unavailable')
              ? 1008
              : 1011,
            'Host processing unavailable'
          );
        }
      })();
    });
    current.addEventListener('error', () => {
      state = 'unavailable';
    });
    current.addEventListener('close', (event) => {
      if (stopped || current !== socket) {
        return;
      }
      state = event.code === 1008 ? 'held' : 'unavailable';
      if (event.code !== 1008) {
        retry = setTimeout(connect, 250);
      }
    });
  };
  const heartbeat = setInterval(() => {
    if (socket && generation !== undefined) {
      send(socket, { generation, type: 'ping', version: 1 });
    }
  }, 15_000);
  const results = setInterval(flush, 500);
  try {
    connect();
  } catch (error) {
    clearInterval(heartbeat);
    clearInterval(results);
    throw error;
  }
  return {
    status: () => ({ generation, state }),
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      state = 'stopped';
      clearTimeout(retry);
      clearInterval(heartbeat);
      clearInterval(results);
      socket?.close(1000, 'Host stopped');
      await processing;
      await flushing;
    },
  };
};
