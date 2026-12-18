import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scratch = await mkdtemp(join(tmpdir(), 'dispatch-do-sql-proof-'));
const modulePath = process.env.MINIFLARE_MODULE ?? 'miniflare';
let worker;
try {
  const scriptPath = join(scratch, 'worker.mjs');
  const build = spawnSync(
    'bun',
    [
      'build',
      fileURLToPath(new URL('sql-worker.mjs', import.meta.url)),
      '--target=browser',
      '--external=node:*',
      '--external=cloudflare:*',
      `--outfile=${scriptPath}`,
    ],
    { encoding: 'utf-8' }
  );
  assert.equal(build.status, 0, build.stderr);
  const { Miniflare, convertV4MiniflareOptions } = await import(modulePath);
  const start = async () => {
    const config = convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      workers: [
        {
          compatibilityDate: '2026-11-01',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: {
            SQL_FIXTURE: { className: 'SqlFixture', useSQLite: true },
          },
          modules: true,
          name: 'dispatch-do-sql-proof',
          script: await readFile(scriptPath, 'utf-8'),
        },
      ],
    });
    config.cf = false;
    config.resourcePersistencePath = join(scratch, 'storage');
    worker = new Miniflare(config);
    await worker.ready;
  };
  const request = async (path, body) => {
    const response = await worker.dispatchFetch(`http://fixture${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
          }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  await start();
  const before = await request('/sql', {});
  assert.deepEqual(before.rows, [
    { name: 'alpha', scope: 'one', value: 1 },
    { name: 'committed', scope: 'one', value: 3 },
    { name: 'alpha', scope: 'two', value: 2 },
  ]);
  const records = await request('/services', {});
  assert.deepEqual(await request('/resume', records), {
    linked: 2,
    replies: 2,
  });
  await worker.dispose();
  worker = undefined;
  await start();
  const after = await request('/snapshot');
  assert.notEqual(after.instance, before.instance);
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(await request('/resume', records), {
    linked: 2,
    replies: 2,
  });
  console.log(
    JSON.stringify({
      environment: 'local-workerd',
      linkedSessions: records.length,
      rows: after.rows.length,
      verified: [
        'positional-get-all-run',
        'missing-row-null',
        'transaction-arguments-and-return',
        'atomic-rollback',
        'worker-restart-persistence',
        'service-link-confirm-replay-denial',
        'service-confirm-rollback',
        'service-correspondence-reply-persistence',
        'service-sibling-isolation',
        'service-admission-deduplication',
      ],
    })
  );
} finally {
  await worker?.dispose();
  await rm(scratch, { force: true, recursive: true });
}
