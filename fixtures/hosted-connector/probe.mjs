import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const { Miniflare, convertV4MiniflareOptions } = await import(
  process.env.MINIFLARE_MODULE ?? 'miniflare'
);
const scratch = await mkdtemp(join(tmpdir(), 'dispatch-cloud-probe-'));
const producerToken = randomUUID();
const stationToken = randomUUID();
const id = randomUUID();
const stationPath = '/stations/probe';
const config = convertV4MiniflareOptions({
  host: '127.0.0.1',
  port: 0,
  workers: [
    {
      bindings: { PRODUCER_TOKEN: producerToken, STATION_TOKEN: stationToken },
      compatibilityDate: '2026-11-01',
      durableObjects: {
        PROBE_MAILBOX: { className: 'ProbeMailbox', useSQLite: true },
      },
      modules: true,
      name: 'dispatch-cloud-probe',
      scriptPath: fileURLToPath(new URL('gateway.mjs', import.meta.url)),
    },
  ],
});
config.cf = false;
config.resourcePersistencePath = join(scratch, 'worker');

let worker;
let connector;
let gateway;
let loseAck = true;
const proxy = createServer(async (request, response) => {
  if (loseAck && request.url.startsWith(`${stationPath}/ack/`)) {
    loseAck = false;
    response.writeHead(503).end();
    return;
  }
  try {
    const received = await fetch(new URL(request.url, gateway), {
      headers: { authorization: request.headers.authorization },
      method: request.method,
    });
    response.writeHead(received.status, { 'content-type': 'application/json' });
    response.end(await received.text());
  } catch {
    response.writeHead(503).end();
  }
});

const startConnector = async (proxyUrl) => {
  const child = spawn(
    'bun',
    [fileURLToPath(new URL('connector.mjs', import.meta.url))],
    {
      env: {
        ...process.env,
        PROBE_DB: join(scratch, 'local.sqlite'),
        PROBE_GATEWAY: proxyUrl,
        STATION_TOKEN: stationToken,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  );
  connector = child;
  const lines = createInterface({ input: child.stdout });
  const [url] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
    once(child, 'exit').then(() => {
      throw new Error('Connector exited at startup');
    }),
  ]);
  return url;
};

const stopConnector = async () => {
  if (
    !connector ||
    connector.exitCode !== null ||
    connector.signalCode !== null
  ) {
    return;
  }
  const exited = once(connector, 'exit');
  connector.kill();
  await exited;
};

const request = (base, path, method, token) =>
  fetch(new URL(path, base), {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    method,
    signal: AbortSignal.timeout(5000),
  });
const json = (result, status) => {
  assert.equal(result.status, status);
  return result.json();
};

try {
  worker = new Miniflare(config);
  gateway = await worker.ready;
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const unauthorized = await request(gateway, stationPath, 'GET');
  assert.equal(unauthorized.status, 401);
  const enqueuePath = `${stationPath}?id=${id}`;
  const stationEnqueue = await request(
    gateway,
    enqueuePath,
    'POST',
    stationToken
  );
  assert.equal(stationEnqueue.status, 401);
  const producerEnqueue = await request(
    gateway,
    enqueuePath,
    'POST',
    producerToken
  );
  assert.equal(producerEnqueue.status, 201);

  const first = await startConnector(proxyUrl);
  assert.deepEqual(await json(await request(first, '/sync', 'POST'), 502), {
    accepted: true,
    acknowledged: false,
  });
  assert.deepEqual(await json(await request(first, '/health', 'GET'), 200), {
    receipts: 1,
  });
  await stopConnector();
  await worker.dispose();
  worker = new Miniflare(config);
  gateway = await worker.ready;
  const pending = await json(
    await request(gateway, stationPath, 'GET', stationToken),
    200
  );
  assert.equal(pending.invocation.id, id);

  const second = await startConnector(proxyUrl);
  assert.deepEqual(await json(await request(second, '/sync', 'POST'), 200), {
    accepted: false,
    acknowledged: true,
  });
  assert.deepEqual(await json(await request(second, '/health', 'GET'), 200), {
    receipts: 1,
  });
  assert.deepEqual(await json(await request(second, '/sync', 'POST'), 200), {
    idle: true,
  });
  const replay = await request(gateway, enqueuePath, 'POST', producerToken);
  assert.equal(replay.status, 200);
  const afterReplay = await json(
    await request(gateway, stationPath, 'GET', stationToken),
    200
  );
  assert.equal(afterReplay.invocation, null);
  console.log(
    'PASS: unauthorized access denied, offline intake retained, lost ACK retried after both restarts, one local receipt'
  );
} finally {
  await stopConnector();
  if (proxy.listening) {
    const closed = once(proxy, 'close');
    proxy.close();
    proxy.closeAllConnections();
    await closed;
  }
  await worker?.dispose();
  await rm(scratch, { force: true, recursive: true });
}
