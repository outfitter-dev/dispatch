import { expect, test } from 'bun:test';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'fixtures/local-exchange/run.sh');
const verifier = join(root, 'fixtures/local-exchange/verify-receipts.ts');
const expectedCommit = '359202eee2fa7fcaf27360864c876d084a2b697c';

const writeExecutable = (path: string, source: string): void => {
  writeFileSync(path, source, { mode: 0o700 });
  chmodSync(path, 0o700);
};

const writePrivateJson = (
  directory: string,
  relativePath: string,
  value: unknown
): void => {
  const path = join(directory, relativePath);
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
};

const createVerifierTree = (directory: string): void => {
  const ids = {
    attemptId: 'attempt:test',
    messageId: 'message:test',
    receiptId: 'receipt:test',
    replyMessageId: 'message:reply',
  };
  writePrivateJson(directory, 'FINAL-MANIFEST.json', {
    consumedRedelivery: {
      additionalNotifications: 0,
      exitCode: 3,
      newAttemptCount: 0,
    },
    finalRexInventory: { blocks: [{ label: 'shell' }] },
    finalRoundTrip: ids,
    globalSettingsIntegrity: { allMatched: true },
    product: { clean: true, head: expectedCommit },
    rawReplay: {
      additionalNotifications: 0,
      claimCountAfter: 1,
      httpStatus: 409,
      response: { outcome: 'rejected' },
    },
    staleGeneration: {
      additionalNotifications: 0,
      exitCode: 3,
      newAttemptCount: 0,
    },
    status: 'complete',
  });
  writePrivateJson(
    directory,
    'phase3-final-359202e/final-roundtrip-proof.json',
    {
      commit: expectedCommit,
      delivery: {
        acceptedReceiptId: ids.receiptId,
        id: ids.attemptId,
        messageId: ids.messageId,
      },
      nativeFacts: ['read', 'ack', 'reply'].map((fact_type) => ({ fact_type })),
      nativeReply: [{ id: ids.replyMessageId }],
      notificationClaim: [{ kind: 'actual_dispatch' }],
    }
  );
  writePrivateJson(directory, 'duplicate-proof.json', {
    messageAdmission: { messageRowsForKey: 1, sameMessageId: true },
    providerDelivery: {
      attemptRowsForMessage: 1,
      providerInvocationUpperBound: 1,
      sameAttemptId: true,
      sameReceiptId: true,
    },
  });
  writePrivateJson(directory, 'faults/unknown-proof.json', {
    providerInvocations: 1,
    reopened: {
      attempt: { status: 'unknown' },
      evidence: { reconciliations: [{ result: 'unknown' }] },
    },
    sameAttempt: true,
    sameState: true,
  });
  writePrivateJson(directory, 'faults/interrupted2-proof.json', {
    providerReinvoked: false,
    reopened: { evidence: { reconciliations: [{ result: 'unknown' }] } },
    status: 'submitting',
  });
  writePrivateJson(directory, 'faults/observation-gap-recovery-proof.json', {
    degradedAfterReopen: { health: 'degraded' },
    gapImport: { gaps: 1 },
    recoveredAfterReopen: { health: 'healthy', lastGapSequence: null },
  });
  writePrivateJson(directory, 'faults/busy-proof.json', {
    nativeFacts: ['read', 'ack', 'reply'].map((fact_type) => ({ fact_type })),
  });
  writeFileSync(join(directory, 'dispatch.db-wal'), 'transient', {
    mode: 0o600,
  });
  writeFileSync(join(directory, 'fake.db-wal'), 'stable', { mode: 0o600 });
};

const createChecksumLines = (directory: string): string[] => {
  const paths: string[] = [];
  const collect = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        collect(path);
      } else if (entry.isFile()) {
        const relativePath = relative(directory, path);
        if (relativePath !== 'SHA256SUMS') {
          paths.push(relativePath);
        }
      }
    }
  };
  collect(directory);
  return paths.toSorted().map((relativePath) => {
    const checksum =
      relativePath === 'dispatch.db-wal'
        ? '0'.repeat(64)
        : new Bun.CryptoHasher('sha256')
            .update(readFileSync(join(directory, relativePath)))
            .digest('hex');
    return `${checksum}  ${relativePath}`;
  });
};

const runVerifier = (directory: string) =>
  Bun.spawnSync([process.execPath, verifier, directory], {
    stderr: 'pipe',
    stdout: 'pipe',
  });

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

test('bootstrap records exact directory identity and retains private launchers', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-fixture-bootstrap-'));
  try {
    const bin = join(directory, 'bin');
    const inputs = join(directory, 'inputs.json');
    const runDirectory = join(directory, 'run-test');
    mkdirSync(bin, { mode: 0o700 });
    writeExecutable(
      join(bin, 'git'),
      `#!/bin/bash
if [[ "$*" == *"rev-parse HEAD"* ]]; then printf '%s\\n' '${expectedCommit}'; exit 0; fi
if [[ "$*" == *"status --porcelain"* ]]; then exit 0; fi
exit 64
`
    );
    const rex = join(bin, 'rex');
    writeExecutable(
      rex,
      `#!/bin/bash
if [[ "$*" == *"whoami --json"* ]]; then printf '%s\\n' '{"instance_id":"instance:test"}'; exit 0; fi
if [[ "$*" == *"list --json"* ]]; then printf '%s\\n' '{"sessions":[{"session_id":"session:test","label":"radio-test"}]}'; exit 0; fi
exit 64
`
    );
    writeFileSync(
      inputs,
      JSON.stringify({
        artifactRoot: directory,
        claude: {
          alias: 'test-claude',
          nativeSessionId: '00000000-0000-4000-8000-000000000001',
        },
        codex: {
          alias: 'test-codex',
          nativeSessionId: '00000000-0000-4000-8000-000000000002',
        },
        executables: {
          bun: process.execPath,
          claude: '/usr/bin/true',
          codex: '/usr/bin/true',
        },
        expectedCommit,
        outputName: 'run-test',
        productRoot: root,
        rex: {
          executable: rex,
          instanceId: 'instance:test',
          server: 'unix:///tmp/test.sock',
          serverLabel: 'test-host',
          sessionId: 'session:test',
          sessionName: 'radio-test',
        },
        stationName: 'local-test',
      }),
      { mode: 0o600 }
    );

    const result = Bun.spawnSync(['/bin/bash', script, 'bootstrap', inputs], {
      env: {
        ...process.env,
        DIS105_EXECUTE: '1',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
      },
      stderr: 'pipe',
      stdout: 'pipe',
    });
    expect(result.exitCode).toBe(0);
    const receipt: unknown = await Bun.file(
      join(runDirectory, 'bootstrap.json')
    ).json();
    const stats = lstatSync(runDirectory, { bigint: true });
    expect(receipt).toMatchObject({
      runRootIdentity: `${stats.dev}:${stats.ino}`,
    });
    expect(
      lstatSync(join(runDirectory, 'claude-launch.sh')).mode % 0o1000
    ).toBe(0o600);
    expect(lstatSync(join(runDirectory, 'codex-launch.sh')).mode % 0o1000).toBe(
      0o600
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('receipt verifier confines paths before exact transient exemptions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-receipts-boundary-'));
  try {
    createVerifierTree(directory);
    const sums = join(directory, 'SHA256SUMS');
    const validLines = createChecksumLines(directory);

    writeFileSync(sums, `${validLines.join('\n')}\n`, { mode: 0o600 });
    const exactTransient = runVerifier(directory);
    expect(exactTransient.exitCode).toBe(0);

    const arbitraryWalLines = validLines.map((line) =>
      line.endsWith('  fake.db-wal') ? `${'0'.repeat(64)}  fake.db-wal` : line
    );
    writeFileSync(sums, `${arbitraryWalLines.join('\n')}\n`, { mode: 0o600 });
    const arbitraryWal = runVerifier(directory);
    expect(arbitraryWal.exitCode).not.toBe(0);
    expect(arbitraryWal.stderr.toString()).toContain(
      'checksum mismatch: fake.db-wal'
    );

    writeFileSync(
      sums,
      `${validLines.join('\n')}\n${'0'.repeat(64)}  ../../escape.db-wal\n`,
      { mode: 0o600 }
    );
    const escapingWal = runVerifier(directory);
    expect(escapingWal.exitCode).not.toBe(0);
    expect(escapingWal.stderr.toString()).toContain(
      'checksum path escaped run root: ../../escape.db-wal'
    );

    const missingLines = validLines.filter(
      (line) => !line.endsWith('  duplicate-proof.json')
    );
    writeFileSync(sums, `${missingLines.join('\n')}\n`, { mode: 0o600 });
    const missingStable = runVerifier(directory);
    expect(missingStable.exitCode).not.toBe(0);
    expect(missingStable.stderr.toString()).toContain(
      'checksum entries do not cover every retained regular file exactly once'
    );

    const duplicate = validLines.find((line) =>
      line.endsWith('  duplicate-proof.json')
    );
    if (duplicate === undefined) {
      throw new Error('missing duplicate-proof checksum fixture');
    }
    writeFileSync(
      sums,
      `${validLines.join('\n')}\n${duplicate.replace(
        '  duplicate-proof.json',
        '  ./duplicate-proof.json'
      )}\n`,
      { mode: 0o600 }
    );
    const duplicateNormalized = runVerifier(directory);
    expect(duplicateNormalized.exitCode).not.toBe(0);
    expect(duplicateNormalized.stderr.toString()).toContain(
      'duplicate checksum path: ./duplicate-proof.json'
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
