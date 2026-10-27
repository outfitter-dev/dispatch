import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'fixtures/local-exchange/run.sh');

test('local exchange fixture stays inert without a command', () => {
  const result = Bun.spawnSync(['/bin/bash', script], {
    env: { ...process.env, DIS105_EXECUTE: '' },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('inert');
});

test('local exchange bootstrap requires explicit opt-in before reading inputs', () => {
  const result = Bun.spawnSync(
    ['/bin/bash', script, 'bootstrap', '/nonexistent/private-inputs.json'],
    {
      env: { ...process.env, DIS105_EXECUTE: '' },
      stderr: 'pipe',
      stdout: 'pipe',
    }
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('DIS105_EXECUTE=1');
});

test('local exchange rejects escaping output paths before source or Rex operations', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-fixture-boundary-'));
  try {
    const inputs = join(directory, 'inputs.json');
    writeFileSync(
      inputs,
      JSON.stringify({
        artifactRoot: directory,
        expectedCommit: '0'.repeat(40),
        outputName: 'run-../../escape',
        productRoot: root,
      }),
      { mode: 0o600 }
    );
    const result = Bun.spawnSync(['/bin/bash', script, 'bootstrap', inputs], {
      env: { ...process.env, DIS105_EXECUTE: '1' },
      stderr: 'pipe',
      stdout: 'pipe',
    });
    expect(result.exitCode).toBe(4);
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString()).toBe('');
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
