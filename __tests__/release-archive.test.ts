import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildReleaseArchives } from '../scripts/build-release-archive.js';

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
  test('builds self-contained Homebrew tarball, verifies symlinked dispatch CLI, and emits SHA256SUMS', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'dispatch-release-test-'));
    tempDirs.push(outDir);

    const result = buildReleaseArchives({
      outDir,
      repoRoot,
      targets: ['darwin-arm64'],
    });

    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.archives).toHaveLength(1);
    const [archive] = result.archives;
    expect(archive).toBeDefined();
    if (archive !== undefined) {
      expect(archive.filename).toBe(
        `dispatch-v${result.version}-darwin-arm64.tar.gz`
      );
      expect(existsSync(archive.path)).toBe(true);
      expect(archive.sha256).toMatch(/^[0-9a-f]{64}$/);
      const checksums = readFileSync(result.checksumsPath, 'utf-8');
      expect(checksums).toContain(`${archive.sha256}  ${archive.filename}`);
    }
  }, 30_000);
});
