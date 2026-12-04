import { Database } from 'bun:sqlite';
import { closeSync, openSync } from 'node:fs';

const station = '/stations/probe';
const { PROBE_GATEWAY, PROBE_DB, PROBE_DROP_ACK, STATION_TOKEN } = process.env;
if (!PROBE_GATEWAY || !PROBE_DB || !STATION_TOKEN) {
  throw new Error('Set PROBE_GATEWAY, PROBE_DB and STATION_TOKEN');
}
const gateway = new URL(PROBE_GATEWAY);
const local = gateway.protocol === 'http:' && gateway.hostname === '127.0.0.1';
const staging =
  gateway.protocol === 'https:' &&
  gateway.hostname.startsWith('dispatch-transport-probe.') &&
  gateway.hostname.endsWith('.workers.dev') &&
  !gateway.port;
if (
  (!local && !staging) ||
  gateway.username ||
  gateway.password ||
  gateway.pathname !== '/' ||
  gateway.search ||
  gateway.hash
) {
  throw new Error('Expected the loopback or dedicated staging gateway origin');
}
let dropAck = PROBE_DROP_ACK === '1';

closeSync(openSync(PROBE_DB, 'a', 0o600));
const db = new Database(PROBE_DB);
db.run('CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY) STRICT');
const insert = db.query('INSERT OR IGNORE INTO receipts(id) VALUES (?)');
const headers = { authorization: `Bearer ${STATION_TOKEN}` };
const outbound = (path, method) =>
  fetch(new URL(path, gateway), {
    headers,
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });

const server = Bun.serve({
  async fetch(request) {
    if (
      request.method === 'GET' &&
      new URL(request.url).pathname === '/health'
    ) {
      return Response.json({
        receipts: db.query('SELECT count(*) AS count FROM receipts').get()
          .count,
      });
    }
    if (
      request.method !== 'POST' ||
      new URL(request.url).pathname !== '/sync'
    ) {
      return new Response(null, { status: 404 });
    }

    try {
      const result = await outbound(station, 'GET');
      if (!result.ok) {
        throw new Error('Pull failed');
      }
      const { invocation } = await result.json();
      if (invocation === null) {
        return Response.json({ idle: true });
      }
      if (
        invocation?.kind !== 'transport_probe' ||
        invocation.station !== 'probe' ||
        typeof invocation.id !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(invocation.id)
      ) {
        return Response.json(
          { error: 'Unexpected invocation' },
          { status: 502 }
        );
      }

      const accepted = insert.run(invocation.id).changes === 1;
      if (dropAck) {
        dropAck = false;
        return Response.json(
          { accepted, acknowledged: false },
          { status: 502 }
        );
      }
      const ack = await outbound(`${station}/ack/${invocation.id}`, 'POST');
      return Response.json(
        { accepted, acknowledged: ack.ok },
        { status: ack.ok ? 200 : 502 }
      );
    } catch {
      return Response.json({ error: 'Gateway unavailable' }, { status: 502 });
    }
  },
  hostname: '127.0.0.1',
  port: 0,
});

console.log(server.url.href);
process.on('SIGTERM', () => {
  server.stop(true);
  db.close();
  process.exit(0);
});
