import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Result, topo, trail } from '@ontrails/core';
import {
  deriveTopoGraph,
  deriveTopoGraphHash,
  readTrailsLock,
  trailsLockSchema,
  writeTrailsLock,
} from '@ontrails/topography';
import { checkDrift } from '@ontrails/warden';
import { z } from 'zod';

const appRoot = fileURLToPath(new URL('..', import.meta.url));

const makeCurrentTopo = () => {
  const status = trail('system.status', {
    description: 'Report the fixture status',
    implementation: () => Result.ok({ status: 'current' as const }),
    input: z.object({}),
    output: z.object({ status: z.literal('current') }),
  });
  return topo('warden-force-audit-fixture', { status });
};

const makeDriftedTopo = () => {
  const status = trail('system.status', {
    description: 'Report the fixture status',
    implementation: () =>
      Result.ok({ revision: 2 as const, status: 'current' as const }),
    input: z.object({}),
    output: z.object({
      revision: z.literal(2),
      status: z.literal('current'),
    }),
  });
  return topo('warden-force-audit-fixture', { status });
};

const writeForcedFixture = async (rootDir: string) => {
  const generatedLock = await readTrailsLock({ dir: appRoot });
  if (generatedLock === null) {
    throw new Error('Expected the generated Dispatch Next trails.lock');
  }

  const generatedStatus = generatedLock.topoGraph.entries.find(
    (entry) => entry.id === 'system.status'
  );
  if (
    generatedStatus?.forces === undefined ||
    generatedStatus.forces.length === 0
  ) {
    throw new Error(
      'Expected system.status force-audit history in trails.lock'
    );
  }

  const currentGraph = deriveTopoGraph(makeCurrentTopo());
  const forcedGraph = {
    ...currentGraph,
    entries: currentGraph.entries.map((entry) =>
      entry.id === 'system.status'
        ? { ...entry, forces: generatedStatus.forces }
        : entry
    ),
  };

  const fixtureLock = trailsLockSchema.parse({
    scope: { app: 'warden-force-audit-fixture' },
    summary: { entities: 0, resources: 0, signals: 0, trails: 1 },
    topoGraph: forcedGraph,
    topoGraphHash: deriveTopoGraphHash(forcedGraph),
    version: generatedLock.version,
  });
  await writeTrailsLock(fixtureLock, { dir: rootDir });

  return generatedStatus.forces;
};

describe('Warden force-audit drift qualification', () => {
  let fixtureRoot: string;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'dispatch-warden-force-audit-'));
  });

  afterEach(() => {
    rmSync(fixtureRoot, { force: true, recursive: true });
  });

  test('treats force-audit history as fresh and retains the audit entries', async () => {
    const forceHistory = await writeForcedFixture(fixtureRoot);

    const result = await checkDrift(fixtureRoot, makeCurrentTopo());
    const persisted = await readTrailsLock({ dir: fixtureRoot });
    const persistedStatus = persisted?.topoGraph.entries.find(
      (entry) => entry.id === 'system.status'
    );

    expect(result).toMatchObject({ stale: false });
    expect(result.committedHash).toBe(result.currentHash);
    expect(persistedStatus?.forces).toEqual(forceHistory);
  });

  test('still reports genuine contract drift with force-audit history present', async () => {
    await writeForcedFixture(fixtureRoot);

    const result = await checkDrift(fixtureRoot, makeDriftedTopo());

    expect(result.stale).toBe(true);
    expect(result.blockedReason).toBeUndefined();
    expect(result.committedHash).not.toBe(result.currentHash);
  });

  test('blocks comparison when the committed artifact hash is corrupt', async () => {
    await writeForcedFixture(fixtureRoot);
    const fixtureLock = await readTrailsLock({ dir: fixtureRoot });
    if (fixtureLock === null) {
      throw new Error('Expected the fixture trails.lock');
    }
    await writeTrailsLock(
      { ...fixtureLock, topoGraphHash: '0'.repeat(64) },
      { dir: fixtureRoot }
    );

    const result = await checkDrift(fixtureRoot, makeCurrentTopo());

    expect(result).toMatchObject({
      committedHash: null,
      currentHash: 'blocked',
      stale: true,
    });
    expect(result.blockedReason).toContain('artifact hash does not match');
  });
});
