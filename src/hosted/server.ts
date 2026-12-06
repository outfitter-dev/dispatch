import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { readSystemStatus } from '../trails/system-status.js';
import { createHostedGateway, invocationId } from './gateway.js';
import { openInvocationLedger } from './ledger.js';

export const hostedSocketPath = (directory: string): string => {
  const stats = lstatSync(directory);
  if (
    !isAbsolute(directory) ||
    !stats.isDirectory() ||
    stats.uid !== process.getuid?.() ||
    stats.mode % 0o1000 !== 0o700
  ) {
    throw new Error(
      'Use an absolute state directory owned by you with mode 0700'
    );
  }
  return join(directory, 'hosted.sock');
};

export const startDispatchServer = async (
  directory: string,
  origin: string,
  token: string,
  station = 'probe'
) => {
  const gateway = createHostedGateway(origin, token, station);
  if (!isAbsolute(directory)) {
    throw new Error('Use an absolute state directory');
  }
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const socket = hostedSocketPath(directory);
  if (lstatSync(socket, { throwIfNoEntry: false })) {
    throw new Error('The local socket path already exists');
  }

  const ledger = openInvocationLedger(
    join(directory, 'hosted.sqlite'),
    gateway.scope
  );
  const operation = station === 'probe' ? 'transport_probe' : 'system.status';
  const execute = () =>
    operation === 'transport_probe'
      ? 'local_probe_completed'
      : JSON.stringify(readSystemStatus());
  const stopped = new AbortController();
  let gatewayState = 'connecting';
  let server: Bun.Server<undefined> | undefined;
  let identity: { dev: number; ino: number } | undefined;
  const cleanupSocket = () => {
    const current = lstatSync(socket, { throwIfNoEntry: false });
    if (
      current?.isSocket() &&
      current.dev === identity?.dev &&
      current.ino === identity.ino
    ) {
      unlinkSync(socket);
    }
  };

  try {
    server = Bun.serve({
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === 'GET' && path === '/status') {
          const { executions, invocation } = ledger.status();
          const result = invocation?.result;
          return Response.json({
            executions,
            gateway: gatewayState,
            invocation: invocation && {
              ...invocation,
              result:
                result && operation === 'system.status'
                  ? JSON.parse(result)
                  : result,
            },
            operation,
            station,
          });
        }
        if (request.method === 'POST' && path.startsWith('/approve/')) {
          const id = invocationId.safeParse(path.slice('/approve/'.length));
          if (id.success && ledger.approve(id.data, execute)) {
            return Response.json({ executed: id.data });
          }
          return Response.json(
            { error: 'Invocation is not waiting for approval' },
            { status: 409 }
          );
        }
        return new Response(null, { status: 404 });
      },
      unix: socket,
    });
    identity = lstatSync(socket);
    chmodSync(socket, 0o600);
  } catch (error) {
    try {
      await server?.stop(true);
    } finally {
      ledger.close();
      cleanupSocket();
    }
    throw error;
  }

  const run = async () => {
    const { signal } = stopped;
    while (!signal.aborted) {
      try {
        const retry = ledger.pendingAck();
        if (retry) {
          await gateway.acknowledge(retry, signal);
          ledger.acknowledge(retry);
        }
        const invocation = await gateway.pull(signal);
        if (invocation) {
          ledger.admit(invocation.id);
          if (ledger.wasExecuted(invocation.id)) {
            await gateway.acknowledge(invocation.id, signal);
            ledger.acknowledge(invocation.id);
          }
        }
        gatewayState = 'connected';
      } catch {
        gatewayState = 'unavailable';
      }
      await Bun.sleep(500);
    }
  };
  const running = run();

  return {
    socket,
    async stop() {
      stopped.abort();
      await server.stop(true);
      await running;
      ledger.close();
      cleanupSocket();
    },
  };
};
