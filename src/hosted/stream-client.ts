import { z } from 'zod';

import { openInvocationLedger } from './ledger.js';

// TypeScript's DOM constructor omits Bun's authenticated client options.
const HostWebSocket = WebSocket as unknown as new (
  url: URL,
  options: Bun.WebSocketOptions
) => WebSocket;

// 4096 decoded characters can expand sixfold through JSON escaping, plus protocol fields.
const generation = z.number().int().positive();
const welcome = z.strictObject({
  generation,
  host: z.string(),
  type: z.literal('welcome'),
  version: z.literal(1),
});
const invocation = z.strictObject({
  generation,
  host: z.string(),
  id: z.uuid(),
  payload: z.string().max(4096),
  sequence: z.number().int().positive(),
  type: z.literal('invocation'),
  version: z.literal(1),
});

export const startHostedStream = (options: {
  host: string;
  ledgerPath: string;
  origin: string;
  token: string;
}) => {
  const url = new URL(options.origin);
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !/^[a-zA-Z0-9_-]+$/.test(options.host) ||
    !options.token.trim()
  ) {
    throw new Error('Set a trusted HTTPS relay origin, host and token');
  }
  const ledger = openInvocationLedger(
    options.ledgerPath,
    new URL(`/hosts/${options.host}`, url).href
  );
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `/hosts/${options.host}/connect`;
  let stopped = false;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state = 'connecting';
  const connect = () => {
    if (stopped) {
      return;
    }
    const current = new HostWebSocket(url, {
      headers: { authorization: `Bearer ${options.token}` },
    });
    socket = current;
    let activeGeneration: number | undefined;
    current.addEventListener('open', () => {
      if (stopped) {
        return;
      }
      current.send(
        JSON.stringify({
          ...ledger.streamIdentity(),
          host: options.host,
          type: 'resume',
          version: 1,
        })
      );
    });
    current.addEventListener('message', (event) => {
      if (stopped) {
        return;
      }
      try {
        if (
          current !== socket ||
          typeof event.data !== 'string' ||
          event.data.length > 32_768
        ) {
          throw new Error('Invalid stream frame');
        }
        const raw: unknown = JSON.parse(event.data);
        const opened = welcome.safeParse(raw);
        if (
          opened.success &&
          opened.data.host === options.host &&
          activeGeneration === undefined
        ) {
          activeGeneration = opened.data.generation;
          state = 'connected';
          return;
        }
        const frame = invocation.parse(raw);
        if (
          frame.host !== options.host ||
          frame.generation !== activeGeneration
        ) {
          throw new Error('Stale stream frame');
        }
        const receipt = ledger.receiveStream(frame);
        current.send(
          JSON.stringify({
            ...receipt,
            generation: activeGeneration,
            host: options.host,
            hostCommittedAt: Date.now(),
            incarnation: ledger.streamIdentity().incarnation,
            type: 'receipt',
            version: 1,
          })
        );
      } catch {
        current.close(1008, 'Invalid stream frame');
      }
    });
    current.addEventListener('error', () => {
      state = 'unavailable';
    });
    current.addEventListener('close', (event) => {
      if (event.code === 1008) {
        state = 'held';
        return;
      }
      state = 'unavailable';
      if (!stopped) {
        timer = setTimeout(connect, 250);
      }
    });
  };
  try {
    connect();
  } catch (error) {
    ledger.close();
    throw error;
  }
  return {
    status: () => ({ ...ledger.streamIdentity(), state }),
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      state = 'stopped';
      clearTimeout(timer);
      socket?.close(1000, 'Host stopped');
      ledger.close();
    },
  };
};
