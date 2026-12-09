import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildReleaseArchives,
  currentHostTarget,
} from '../scripts/build-release-archive.js';
import type { ReleaseTarget } from '../scripts/build-release-archive.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

describe('Release archive packaging (DIS-164)', () => {
  test('builds native + cross-platform tarballs with target-specific OXC bindings, release metadata, and extracted CLI/hook smoke verification', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'dispatch-release-test-'));
    tempDirs.push(outDir);

    const hostTarget = currentHostTarget() ?? 'darwin-arm64';
    const crossTarget: ReleaseTarget =
      hostTarget === 'linux-x64' ? 'darwin-arm64' : 'linux-x64';
    const expectedCrossBinding =
      crossTarget === 'darwin-arm64'
        ? '@oxc-parser/binding-darwin-arm64'
        : '@oxc-parser/binding-linux-x64-gnu';

    const result = buildReleaseArchives({
      outDir,
      repoRoot,
      targets: [hostTarget, crossTarget],
    });

    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(result.archives).toHaveLength(2);

    const checksums = readFileSync(result.checksumsPath, 'utf-8');
    for (const archive of result.archives) {
      expect(existsSync(archive.path)).toBe(true);
      expect(archive.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(checksums).toContain(`${archive.sha256}  ${archive.filename}`);
    }

    const crossArchive = result.archives.find(
      (entry) => entry.target === crossTarget
    );
    expect(crossArchive).toBeDefined();
    if (crossArchive !== undefined) {
      const listing = Bun.spawnSync(['tar', '-tzf', crossArchive.path], {
        stdout: 'pipe',
      });
      expect(listing.exitCode).toBe(0);
      const entries = listing.stdout.toString();
      expect(entries).toContain('release-metadata.json');
      expect(entries).toContain(`node_modules/${expectedCrossBinding}/`);
      if (crossTarget.startsWith('linux-')) {
        expect(entries).not.toContain('binding-linux-x64-musl');
        expect(entries).not.toContain('binding-linux-arm64-musl');
      }
    }
  }, 60_000);
});
