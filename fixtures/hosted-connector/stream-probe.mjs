import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { StreamMailbox } from './stream.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'dispatch-stream-proof-'));
const producerToken = process.env.PRODUCER_TOKEN ?? randomUUID();
const hostToken = process.env.HOST_TOKEN ?? randomUUID();
const staging = process.env.PROBE_STAGING_URL;
const modulePath = process.env.MINIFLARE_MODULE ?? 'miniflare';
let worker;
let child;
let origin = staging;
const startWorker = async (port) => {
  const { Miniflare, convertV4MiniflareOptions } = await import(modulePath);
  const config = convertV4MiniflareOptions({
    host: '127.0.0.1',
    port,
    workers: [
      {
        bindings: { HOST_TOKEN: hostToken, PRODUCER_TOKEN: producerToken },
        compatibilityDate: '2026-11-01',
        durableObjects: {
          PROBE_MAILBOX: { className: 'ProbeMailbox', useSQLite: true },
        },
        modules: ['gateway.mjs', 'stream.mjs'].map((name) => ({
          path: fileURLToPath(new URL(name, import.meta.url)),
          type: 'ESModule',
        })),
        name: 'dispatch-stream-probe',
        scriptPath: fileURLToPath(new URL('gateway.mjs', import.meta.url)),
      },
    ],
  });
  config.cf = false;
  config.resourcePersistencePath = join(scratch, 'worker');
  worker = new Miniflare(config);
  origin = String(await worker.ready);
};
const runHost = async (settle = 300) => {
  const client = fileURLToPath(
    new URL('../../src/hosted/stream-client.ts', import.meta.url)
  );
  await writeFile(
    join(scratch, 'host.ts'),
    `import { startHostedStream } from ${JSON.stringify(client)};\nconst host = startHostedStream({host:'probe',origin:process.env.RELAY!,token:process.env.HOST_TOKEN!,ledgerPath:process.env.LEDGER!});\nprocess.once('SIGTERM',()=>{host.stop();process.exit(0)});\n`
  );
  child = spawn('bun', ['--no-env-file', join(scratch, 'host.ts')], {
    env: {
      ...process.env,
      HOST_TOKEN: hostToken,
      LEDGER: join(scratch, 'host.sqlite'),
      RELAY: origin,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await delay(settle);
  assert.equal(child.exitCode, null);
};
const stopHost = async () => {
  if (child?.exitCode === null) {
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    await done;
  }
};
const post = async (id, payload, wait = 1000, fault = '') => {
  const response = await fetch(
    new URL(`/hosts/probe/stream?wait=${wait}&fault=${fault}`, origin),
    {
      body: JSON.stringify({ id, payload }),
      headers: {
        authorization: `Bearer ${producerToken}`,
        'content-type': 'application/json',
      },
      method: 'POST',
    }
  );
  assert.equal(response.status, 200);
  return response.json();
};
try {
  const fastReceipt = { id: randomUUID(), result: 'fast', sequence: 1 };
  const fastMailbox = new StreamMailbox(
    {
      storage: {
        get() {
          for (const waiter of fastMailbox.waiters.values()) {
            waiter.resolve(fastReceipt);
          }
          return Promise.resolve();
        },
      },
    },
    {}
  );
  assert.deepEqual(await fastMailbox.wait(1, 1000), fastReceipt);
  assert.equal(fastMailbox.waiters.size, 0);
  if (!staging) {
    await startWorker(0);
  }
  assert.ok(producerToken !== hostToken);
  const unauthorized = await fetch(new URL('/hosts/probe/connect', origin), {
    headers: { authorization: `Bearer ${producerToken}` },
  });
  assert.equal(unauthorized.status, 401);
  for (const invalid of [
    null,
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', payload: 'invalid' },
    { id: [randomUUID()], payload: 'invalid-array' },
    { id: randomUUID(), payload: 'x'.repeat(4097) },
  ]) {
    const response = await fetch(new URL('/hosts/probe/stream', origin), {
      body: JSON.stringify(invalid),
      headers: { authorization: `Bearer ${producerToken}` },
      method: 'POST',
    });
    assert.equal(response.status, 400);
  }
  const queued = randomUUID();
  const admitted = await post(queued, 'before-connect', 10);
  assert.equal(admitted.receipt, null);
  await runHost(0);
  const handover = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      post(randomUUID(), `handover-${index}`)
    )
  );
  assert.ok(handover.every((value) => value.receipt));
  const firstReceipt = await post(queued, 'before-connect');
  assert.equal(firstReceipt.receipt.result, 'before-connect');
  for (const payload of [
    '"'.repeat(4096),
    '"'.repeat(4050),
    '\u0000'.repeat(4096),
    'x'.repeat(4096),
  ]) {
    const boundary = await post(randomUUID(), payload);
    assert.equal(boundary.receipt.result, payload);
  }
  const afterBoundary = await post(randomUUID(), 'after-boundary');
  assert.equal(afterBoundary.receipt.result, 'after-boundary');
  const samples = [];
  const hostSamples = [];
  for (let index = 0; index < 40; index += 1) {
    const start = performance.now();
    const wallStart = Date.now();
    const value = await post(randomUUID(), `sample-${index}`);
    assert.equal(value.receipt.result, `sample-${index}`);
    samples.push(performance.now() - start);
    hostSamples.push(value.receipt.hostCommittedAt - wallStart);
  }
  for (const fault of ['commit', 'receipt']) {
    const id = randomUUID();
    const first = await post(id, `fault-${fault}`, 1000, fault);
    const retried = first.receipt ? first : await post(id, `fault-${fault}`);
    const result = retried.receipt;
    assert.equal(result.result, `fault-${fault}`);
  }
  const raced = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      post(randomUUID(), `race-${index}`)
    )
  );
  assert.ok(raced.every((value) => value.receipt));
  await stopHost();
  const interrupted = randomUUID();
  const offline = await post(interrupted, 'offline', 10);
  assert.equal(offline.receipt, null);
  const start = performance.now();
  await runHost();
  const resumed = await post(interrupted, 'offline');
  assert.equal(resumed.receipt.result, 'offline');
  const replay = await post(interrupted, 'offline');
  assert.equal(replay.sequence, resumed.sequence);
  const cold = performance.now() - start;
  if (!staging) {
    const { port } = new URL(origin);
    await worker.dispose();
    await startWorker(Number(port));
    await delay(500);
    const restored = await post(interrupted, 'offline');
    assert.equal(restored.receipt.result, 'offline');
  }
  await stopHost();
  const fencePath = join(scratch, 'fence.ts');
  await writeFile(
    fencePath,
    `import assert from 'node:assert/strict';import {once} from 'node:events';import {Database} from 'bun:sqlite';
const db=new Database(process.env.LEDGER,{readonly:true});const identity=db.query('SELECT incarnation,cursor FROM hosted_stream_identity').get();db.close();
const origin=new URL(process.env.RELAY);origin.protocol=origin.protocol==='https:'?'wss:':'ws:';origin.pathname='/hosts/probe/connect';
async function open(){const socket=new WebSocket(origin,{headers:{authorization:'Bearer '+process.env.HOST_TOKEN}});socket.addEventListener('open',()=>socket.send(JSON.stringify({...identity,host:'probe',type:'resume',version:1})));const [event]=await once(socket,'message');return {socket,frame:JSON.parse(event.data)}}
const first=await open();const closed=once(first.socket,'close');const second=await open();const [event]=await closed;assert.equal(event.code,1008);assert.ok(second.frame.generation>first.frame.generation);second.socket.close();process.exit(0);
`
  );
  const fenced = spawnSync('bun', [fencePath], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOST_TOKEN: hostToken,
      LEDGER: join(scratch, 'host.sqlite'),
      RELAY: origin,
    },
    timeout: 5000,
  });
  assert.equal(fenced.status, 0, fenced.stderr);
  const checked = spawnSync(
    'bun',
    [
      '-e',
      `import {Database} from 'bun:sqlite'; const db=new Database(process.env.LEDGER,{readonly:true});console.log(JSON.stringify(db.query('SELECT count(*) AS count FROM hosted_stream_receipts').get()));db.close();`,
    ],
    {
      encoding: 'utf-8',
      env: { ...process.env, LEDGER: join(scratch, 'host.sqlite') },
    }
  );
  assert.equal(checked.status, 0);
  const reservationCount = JSON.parse(checked.stdout).count;
  assert.equal(reservationCount, 69);
  samples.sort((a, b) => a - b);
  hostSamples.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      bun: spawnSync('bun', ['--version'], { encoding: 'utf-8' }).stdout.trim(),
      coldReconnectMs: cold,
      echoP50Ms: samples[19],
      echoP95Ms: samples[37],
      environment: staging ? 'staging' : 'local-workerd',
      hostReceiptP50Ms: hostSamples[19],
      hostReceiptP95Ms: hostSamples[37],
      node: process.version,
      reservationCount,
      samples: samples.length,
      verified: [
        'commit-before-connect',
        'role-auth',
        'warm-echo',
        'fast-waiter-during-durable-lookup',
        'offline-resume',
        'producer-replay',
        'host-restart',
        'commit-drop',
        'receipt-drop',
        'concurrent-admission',
        'catchup-admission-race',
        'invalid-admission-rejected',
        'escaped-wire-boundaries',
        'competing-connection-fenced',
        ...(staging ? [] : ['relay-restart']),
      ],
    })
  );
} finally {
  await stopHost();
  await worker?.dispose();
  await rm(scratch, { force: true, recursive: true });
}
