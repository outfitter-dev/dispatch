import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const stagingUrl = process.env.PROBE_STAGING_URL;
const statusProbe = process.env.PROBE_SYSTEM_STATUS === '1';
assert.ok(
  !statusProbe || !stagingUrl,
  'The enrolled-station proof uses local workerd'
);
const producerToken = stagingUrl ? process.env.PRODUCER_TOKEN : randomUUID();
const stationToken = stagingUrl ? process.env.STATION_TOKEN : randomUUID();
assert.ok(
  producerToken && stationToken && producerToken !== stationToken,
  'Set distinct PRODUCER_TOKEN and STATION_TOKEN for the staging probe'
);
const id = randomUUID();
const scratch = await mkdtemp(join(tmpdir(), 'dispatch-cloud-probe-'));

const dispatchBin = fileURLToPath(
  new URL('../../bin/server.ts', import.meta.url)
);
const stateDir = join(scratch, 'station');
const dispatchCli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
const dispatchEnv = {
  DISPATCH_HOSTED_STATE_DIR: stateDir,
  DISPATCH_NEXT_DB: join(scratch, 'identity.sqlite'),
  PATH: process.env.PATH,
};
const execute = promisify(execFile);
let station = 'probe';
let worker;
let server;
const startWorker = async (port = 0) => {
  const { Miniflare, convertV4MiniflareOptions } = await import(
    process.env.MINIFLARE_MODULE ?? 'miniflare'
  );
  const config = convertV4MiniflareOptions({
    host: '127.0.0.1',
    port,
    workers: [
      {
        bindings: {
          PROBE_STATION_ID: station,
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

const startServer = (gateway) => {
  server = spawn('bun', ['--no-env-file', dispatchBin, 'serve'], {
    env: {
      ...dispatchEnv,
      DISPATCH_HOSTED_GATEWAY: gateway.href,
      ...(statusProbe ? { DISPATCH_HOSTED_STATION_ID: station } : {}),
      DISPATCH_HOSTED_STATION_TOKEN: stationToken,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
};

const local = async (...args) => {
  const result = await execute('bun', ['--no-env-file', dispatchBin, ...args], {
    env: dispatchEnv,
    timeout: 5000,
  });
  return JSON.parse(result.stdout);
};

const awaitStatus = async (predicate) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && server.exitCode === null) {
    try {
      const status = await local('status');
      if (predicate(status)) {
        return status;
      }
    } catch {
      // The child may still be binding its local socket.
    }
    await delay(100);
  }
  throw new Error('Dispatch server did not reach the expected state');
};

const stopServer = async () => {
  if (!server || server.exitCode !== null || server.signalCode !== null) {
    return;
  }
  const child = server;
  const force = setTimeout(() => child.kill('SIGKILL'), 6000);
  const exited = once(child, 'exit');
  child.kill();
  try {
    const [code] = await exited;
    assert.equal(code, 0, 'Dispatch server did not shut down cleanly');
  } finally {
    clearTimeout(force);
  }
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
  let expectedResult = 'local_probe_completed';
  if (statusProbe) {
    const enrolled = await execute(
      'bun',
      [
        '--no-env-file',
        dispatchCli,
        'station',
        'ensure',
        '--name',
        'hosted-proof',
      ],
      { env: dispatchEnv, timeout: 5000 }
    );
    station = JSON.parse(enrolled.stdout).id;
    const status = await execute(
      'bun',
      ['--no-env-file', dispatchCli, 'system', 'status'],
      { env: dispatchEnv, timeout: 5000 }
    );
    expectedResult = JSON.parse(status.stdout);
  }
  const stationPath = `/stations/${station}`;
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
  if (statusProbe) {
    await assert.rejects(
      execute('bun', ['--no-env-file', dispatchBin, 'serve'], {
        env: {
          ...dispatchEnv,
          DISPATCH_HOSTED_GATEWAY: gateway.href,
          DISPATCH_HOSTED_STATION_ID: 'st_00000000000000000000000000',
          DISPATCH_HOSTED_STATION_TOKEN: stationToken,
        },
        timeout: 5000,
      }),
      /station is not enrolled/
    );
    const differentStation = await request(
      gateway,
      '/stations/st_00000000000000000000000000',
      'GET',
      stationToken
    );
    assert.equal(differentStation.status, 404);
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

  startServer(gateway);
  const waiting = await awaitStatus((status) => status.invocation?.id === id);
  assert.equal(waiting.executions, 0);
  assert.equal(waiting.station, station);
  assert.equal(
    waiting.operation,
    statusProbe ? 'system.status' : 'transport_probe'
  );
  assert.deepEqual(waiting.invocation, { acknowledged: 0, id, result: null });
  await assert.rejects(
    local('approve', randomUUID()),
    /not waiting for approval|Command failed/
  );
  const remoteApproval = await request(
    gateway,
    `/approve/${id}`,
    'POST',
    stationToken
  );
  assert.equal(remoteApproval.status, 404);

  await stopServer();
  startServer(gateway);
  const reopened = await awaitStatus(
    (status) => status.gateway === 'connected'
  );
  assert.deepEqual(reopened.invocation, waiting.invocation);
  assert.equal(reopened.executions, 0);
  const pending = await json(
    await request(gateway, stationPath, 'GET', stationToken),
    200
  );
  assert.equal(pending.invocation.id, id);

  if (worker) {
    await worker.dispose();
    worker = undefined;
  }
  assert.deepEqual(await local('approve', id), { executed: id });
  if (!stagingUrl) {
    const held = await awaitStatus(
      (status) => status.gateway === 'unavailable'
    );
    assert.equal(held.invocation.acknowledged, 0);
    assert.equal(held.executions, 1);
    await stopServer();
    gateway = await startWorker(Number(gateway.port));
    startServer(gateway);
  }
  const complete = await awaitStatus(
    (status) => status.invocation?.acknowledged === 1
  );
  assert.deepEqual(complete.invocation, {
    acknowledged: 1,
    id,
    result: expectedResult,
  });
  assert.equal(complete.executions, 1);
  await assert.rejects(
    local('approve', id),
    /not waiting for approval|Command failed/
  );

  const replay = await request(gateway, enqueuePath, 'POST', producerToken);
  assert.equal(replay.status, 200);
  const afterReplay = await json(
    await request(gateway, stationPath, 'GET', stationToken),
    200
  );
  assert.equal(afterReplay.invocation, null);
  console.log(
    `PASS (${stagingUrl ? 'Cloudflare staging' : 'local workerd restart'}): Dispatch pulled one ${statusProbe ? 'enrolled-station system.status' : 'transport'} invocation, required exact local approval, executed once, persisted the ACK and suppressed producer replay`
  );
} finally {
  try {
    await stopServer();
  } finally {
    await worker?.dispose();
    await rm(scratch, { force: true, recursive: true });
  }
}
