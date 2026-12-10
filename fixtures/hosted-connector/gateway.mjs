import { DurableObject } from 'cloudflare:workers';
import { StreamMailbox } from './stream.mjs';

const hostPath = (env) => `/hosts/${env.PROBE_HOST_ID ?? 'probe'}`;
const invocationId = /^[a-f0-9-]{36}$/;
const response = (status, value) =>
  Response.json(value, {
    headers: { 'cache-control': 'no-store' },
    status,
  });
const encoder = new TextEncoder();

const authorized = (header, token) => {
  if (!token || !header) {
    return false;
  }
  const received = encoder.encode(header);
  const expected = encoder.encode(`Bearer ${token}`);
  return (
    received.length === expected.length &&
    crypto.subtle.timingSafeEqual(received, expected)
  );
};

export class ProbeMailbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.stream = new StreamMailbox(ctx, env);
  }
  webSocketMessage(socket, message) {
    return this.stream.webSocketMessage(socket, message);
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const host = hostPath(this.env);
    if (path === `${host}/connect` || path === `${host}/stream`) {
      return this.stream.fetch(request);
    }
    const producer = request.method === 'POST' && path === host;
    const pull = request.method === 'GET' && path === host;
    const ack = request.method === 'POST' && path.startsWith(`${host}/ack/`);
    if (!producer && !pull && !ack) {
      return response(404, { error: 'Unknown probe route' });
    }

    if (pull) {
      const row = await this.ctx.storage.get('invocation');
      return response(200, {
        invocation: row && !row.acknowledged ? row.invocation : null,
      });
    }

    const id = producer
      ? new URL(request.url).searchParams.get('id')
      : path.slice(`${host}/ack/`.length);
    if (!id || !invocationId.test(id)) {
      return response(400, { error: 'Invalid probe ID' });
    }
    return this.ctx.storage.transaction(async (storage) => {
      const row = await storage.get('invocation');
      if (producer && !row) {
        const hostId = this.env.PROBE_HOST_ID ?? 'probe';
        const invocation = {
          host: hostId,
          id,
          kind: hostId === 'probe' ? 'transport_probe' : 'system_status',
        };
        await storage.put('invocation', { acknowledged: false, invocation });
        return response(201, { invocation });
      }
      if (row?.invocation.id !== id) {
        return response(409, {
          error: 'Invocation does not match the probe mailbox',
        });
      }
      if (producer) {
        return response(200, { invocation: row.invocation });
      }
      await storage.put('invocation', { ...row, acknowledged: true });
      return response(200, { acknowledged: id });
    });
  }
}

export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    const producer =
      request.method === 'POST' &&
      (path === hostPath(env) || path === `${hostPath(env)}/stream`);
    const token = producer ? env.PRODUCER_TOKEN : env.HOST_TOKEN;
    if (!authorized(request.headers.get('authorization'), token)) {
      return response(401, { error: 'Unauthorized' });
    }
    return env.PROBE_MAILBOX.get(
      env.PROBE_MAILBOX.idFromName(env.PROBE_MAILBOX_KEY ?? 'probe')
    ).fetch(request);
  },
};
