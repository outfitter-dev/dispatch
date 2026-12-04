import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const stagingUrl = process.env.PROBE_STAGING_URL;
const producerToken = stagingUrl ? process.env.PRODUCER_TOKEN : randomUUID();
const stationToken = stagingUrl ? process.env.STATION_TOKEN : randomUUID();
assert.ok(
  producerToken && stationToken && producerToken !== stationToken,
  'Set distinct PRODUCER_TOKEN and STATION_TOKEN for the staging probe'
);
const id = randomUUID();
const stationPath = '/stations/probe';
const scratch = await mkdtemp(join(tmpdir(), 'dispatch-cloud-probe-'));

let worker;
let connector;
const startWorker = async () => {
  const { Miniflare, convertV4MiniflareOptions } = await import(
    process.env.MINIFLARE_MODULE ?? 'miniflare'
  );
  const config = convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    workers: [
      {
        bindings: {
          PRODUCER_TOKEN: producerToken,
          STATION_TOKEN: stationToken,
        },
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
  worker = new Miniflare(config);
  return worker.ready;
};

const startConnector = async (gateway, dropAck = false) => {
  const child = spawn(
    'bun',
    [fileURLToPath(new URL('connector.mjs', import.meta.url))],
    {
      env: {
        PATH: process.env.PATH,
        PROBE_DB: join(scratch, 'local.sqlite'),
        PROBE_DROP_ACK: dropAck ? '1' : '0',
        PROBE_GATEWAY: gateway.href,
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
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
const json = (result, status) => {
  assert.equal(result.status, status);
  return result.json();
};

try {
  let gateway = stagingUrl ? new URL(stagingUrl) : await startWorker();
  if (stagingUrl) {
    assert.ok(
      gateway.protocol === 'https:' &&
        gateway.hostname.startsWith('dispatch-transport-probe.') &&
        gateway.hostname.endsWith('.workers.dev') &&
        !gateway.username &&
        !gateway.password &&
        !gateway.port &&
        gateway.pathname === '/' &&
        !gateway.search &&
        !gateway.hash,
      'Expected the dedicated staging workers.dev HTTPS origin'
    );
  }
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
  const producerPull = await request(
    gateway,
    stationPath,
    'GET',
    producerToken
  );
  assert.equal(producerPull.status, 401);
  const producerEnqueue = await request(
    gateway,
    enqueuePath,
    'POST',
    producerToken
  );
  assert.equal(producerEnqueue.status, 201);

  const first = await startConnector(gateway, true);
  assert.deepEqual(await json(await request(first, '/sync', 'POST'), 502), {
    accepted: true,
    acknowledged: false,
  });
  assert.deepEqual(await json(await request(first, '/health', 'GET'), 200), {
    receipts: 1,
  });
  await stopConnector();
  if (worker) {
    await worker.dispose();
    gateway = await startWorker();
  }
  const pending = await json(
    await request(gateway, stationPath, 'GET', stationToken),
    200
  );
  assert.equal(pending.invocation.id, id);

  const second = await startConnector(gateway);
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
    `PASS (${stagingUrl ? 'Cloudflare staging' : 'local workerd restart'}): unauthorized access denied, offline intake retained, omitted ACK retried after connector restart, one local receipt`
  );
} finally {
  await stopConnector();
  await worker?.dispose();
  await rm(scratch, { force: true, recursive: true });
}
