import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimLocalHostOwner } from '../src/hosted/host-owner.js';

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) {
    rmSync(path, { force: true, recursive: true });
  }
});
const host = { hostId: 'studio', incarnation: 'one', tenantId: 'tenant' };
test('local host ownership excludes another factory until the exact owner releases', () => {
  const database = new Database(':memory:');
  const release = claimLocalHostOwner(database, host);
  expect(() => claimLocalHostOwner(database, host)).toThrow(
    'host_already_running'
  );
  release();
  const replacement = claimLocalHostOwner(database, host);
  release();
  expect(() => claimLocalHostOwner(database, host)).toThrow(
    'host_already_running'
  );
  replacement();
  database.close();
});
test('a crashed local owner can be recovered without replacing a live process', async () => {
  const path = mkdtempSync(join(tmpdir(), 'dispatch-owner-'));
  paths.push(path);
  const file = join(path, 'owner.sqlite');
  const module = new URL('../src/hosted/host-owner.ts', import.meta.url)
    .pathname;
  const script = `import {Database} from 'bun:sqlite'; import {claimLocalHostOwner} from ${JSON.stringify(module)}; const db=new Database(${JSON.stringify(file)}); claimLocalHostOwner(db,${JSON.stringify(host)}); console.log('ready'); await Bun.stdin.text();`;
  const child = Bun.spawn([process.execPath, '-e', script], {
    stderr: 'pipe',
    stdin: 'pipe',
    stdout: 'pipe',
  });
  try {
    const reader = child.stdout.getReader();
    const ready = await reader.read();
    expect(new TextDecoder().decode(ready.value)).toContain('ready');
    reader.releaseLock();
    const database = new Database(file);
    expect(() => claimLocalHostOwner(database, host)).toThrow(
      'host_already_running'
    );
    child.kill('SIGKILL');
    await child.exited;
    const release = claimLocalHostOwner(database, host);
    release();
    database.close();
  } finally {
    child.kill();
    await child.exited;
  }
});
