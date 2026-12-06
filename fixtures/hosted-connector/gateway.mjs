import { DurableObject } from 'cloudflare:workers';

const stationPath = (env) => `/stations/${env.PROBE_STATION_ID ?? 'probe'}`;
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
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const station = stationPath(this.env);
    const producer = request.method === 'POST' && path === station;
    const pull = request.method === 'GET' && path === station;
    const ack = request.method === 'POST' && path.startsWith(`${station}/ack/`);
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
      : path.slice(`${station}/ack/`.length);
    if (!id || !invocationId.test(id)) {
      return response(400, { error: 'Invalid probe ID' });
    }
    return this.ctx.storage.transaction(async (storage) => {
      const row = await storage.get('invocation');
      if (producer && !row) {
        const stationId = this.env.PROBE_STATION_ID ?? 'probe';
        const invocation = {
          id,
          kind: stationId === 'probe' ? 'transport_probe' : 'system_status',
          station: stationId,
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
    const producer = request.method === 'POST' && path === stationPath(env);
    const token = producer ? env.PRODUCER_TOKEN : env.STATION_TOKEN;
    if (!authorized(request.headers.get('authorization'), token)) {
      return response(401, { error: 'Unauthorized' });
    }
    return env.PROBE_MAILBOX.get(
      env.PROBE_MAILBOX.idFromName(env.PROBE_MAILBOX_KEY ?? 'probe')
    ).fetch(request);
  },
};
