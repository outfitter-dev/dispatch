import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runDoctorChecks } from '../src/cli/doctor.js';
import { parseCliVersion } from '../src/versions/catalog.js';
import {
  createCliVersions,
  readUpdateNotice,
} from '../src/versions/inventory.js';
import { readLatestVersions } from '../src/versions/latest.js';
import type { FetchLatest } from '../src/versions/latest.js';
import {
  cliProvenanceOf,
  probeInstalledCli,
  readCliVersionSync,
} from '../src/versions/probe.js';
import { describeUpdates, isOlderVersion } from '../src/versions/report.js';

const tempDirs: string[] = [];

const makeEnv = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-versions-'));
  tempDirs.push(dir);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  return {
    bin,
    cache: join(dir, 'state', 'version-check.json'),
    env: { DISPATCH_STATE_DIR: join(dir, 'state'), PATH: bin },
  };
};

const fakeCli = (bin: string, name: string, script: string): string => {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
};

/** Answers every vendor with one version, and counts the requests. */
const vendor = (version: string) => {
  const urls: string[] = [];
  const fetchLatest: FetchLatest = (url) => {
    urls.push(url);
    return Promise.resolve(
      Response.json(
        new URL(url).hostname === 'api.github.com'
          ? { tag_name: `v${version}` }
          : { version }
      )
    );
  };
  return { fetchLatest, urls };
};

const offline: FetchLatest = () => Promise.reject(new TypeError('offline'));

const versionOf = async (
  latest: ReturnType<typeof readLatestVersions>,
  cli: 'codex' | 'rex'
) => {
  const versions = await latest;
  return versions[cli].version;
};

const at = (iso: string) => () => new Date(iso);

const writeCache = (path: string, codex: string): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      entries: {
        codex: {
          checkedAt: new Date().toISOString(),
          failedAt: null,
          version: codex,
        },
      },
      version: 1,
    })
  );
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe('installed CLI versions (DIS-172)', () => {
  test('reads each CLI’s own version format and rejects unrelated tools', () => {
    expect(parseCliVersion('codex', 'codex-cli 0.180.0\n')).toBe('0.180.0');
    expect(parseCliVersion('claude', '2.1.358 (Claude Code)\n')).toBe(
      '2.1.358'
    );
    expect(parseCliVersion('rex', 'rex 1.0.1\ncommit: 0.0.9\n')).toBe('1.0.1');
    expect(parseCliVersion('agy', '1.6.4\n')).toBe('1.6.4');
    expect(parseCliVersion('amber', 'amber 0.2.5\n')).toBe('0.2.5');
    expect(parseCliVersion('codex', 'codex-cli 0.181.0-alpha.2')).toBe(
      '0.181.0-alpha.2'
    );
    expect(
      parseCliVersion('amber', 'Amber CMD (amberframework.org) - v1.4.1')
    ).toBeNull();
    expect(parseCliVersion('claude', '2.1.358')).toBeNull();
  });

  test('infers how a CLI was installed from its real path', () => {
    const provenance = (path: string) => cliProvenanceOf(path, '/home/me');
    expect(provenance('/opt/homebrew/Cellar/rex/1.0.1/bin/rex')).toBe(
      'homebrew'
    );
    expect(
      provenance('/home/me/.local/share/mise/installs/npm-codex/1/bin/codex')
    ).toBe('mise');
    expect(
      provenance('/home/me/.bun/install/global/node_modules/codex/bin/codex.js')
    ).toBe('bun');
    expect(
      provenance('/usr/local/lib/node_modules/@openai/codex/bin/codex.js')
    ).toBe('npm');
    expect(provenance('/usr/bin/codex')).toBe('system');
    expect(provenance('/home/me/.local/share/claude/versions/2.1.358')).toBe(
      'standalone'
    );
    expect(provenance('/srv/tools/codex')).toBe('unknown');
  });

  test('keeps the path when a CLI fails, prints nonsense, or is configured elsewhere', async () => {
    const { bin, env } = makeEnv();
    const broken = fakeCli(bin, 'claude', 'echo "2.0.0 (Claude Code)"; exit 3');
    const odd = fakeCli(bin, 'rex', 'echo "something else"');
    const configured = fakeCli(bin, 'my-agy', 'echo 1.6.4');
    expect(await probeInstalledCli('claude', env)).toMatchObject({
      path: broken,
      version: null,
    });
    expect(await probeInstalledCli('rex', env)).toMatchObject({
      path: odd,
      version: null,
    });
    expect(
      await probeInstalledCli('agy', {
        ...env,
        DISPATCH_AGY_PATH: configured,
      })
    ).toMatchObject({ path: configured, version: '1.6.4' });
    expect(await probeInstalledCli('agy', env)).toEqual({
      cli: 'agy',
      path: null,
      provenance: null,
      version: null,
    });
    expect(readCliVersionSync('agy', configured)).toBe('1.6.4');
    expect(readCliVersionSync('codex', join(bin, 'missing'))).toBeNull();
  });
});

test('a CLI whose child keeps its output open cannot hold up a check', async () => {
  const { bin, env } = makeEnv();
  const sleep = Bun.which('sleep') ?? 'sleep';
  const path = fakeCli(bin, 'codex', `${sleep} 20\necho 9.9.9`);
  const started = performance.now();
  expect(await probeInstalledCli('codex', env, 200)).toMatchObject({
    path,
    version: null,
  });
  expect(performance.now() - started).toBeLessThan(5000);
});

describe('latest CLI versions (DIS-172)', () => {
  test('caches answers for six hours in an owner-only file', async () => {
    const { cache, env } = makeEnv();
    const first = vendor('1.2.3');
    const fresh = await readLatestVersions({
      env,
      fetchLatest: first.fetchLatest,
      now: at('2026-12-26T12:00:00.000Z'),
      policy: 'normal',
    });
    expect(fresh.dispatch).toEqual({
      checkedAt: '2026-12-26T12:00:00.000Z',
      version: '1.2.3',
    });
    expect(fresh.codex.version).toBe('1.2.3');
    expect(first.urls).toHaveLength(6);
    expect(statSync(cache).mode % 0o1000).toBe(0o600);

    const later = vendor('1.3.0');
    const read = (now: string, policy: 'cached' | 'normal' | 'refresh') =>
      readLatestVersions({
        env,
        fetchLatest: later.fetchLatest,
        now: at(now),
        policy,
      });
    expect(
      await versionOf(read('2026-12-26T17:59:00.000Z', 'normal'), 'rex')
    ).toBe('1.2.3');
    expect(
      await versionOf(read('2026-12-28T00:00:00.000Z', 'cached'), 'rex')
    ).toBe('1.2.3');
    expect(later.urls).toHaveLength(0);
    expect(
      await versionOf(read('2026-12-26T18:01:00.000Z', 'normal'), 'rex')
    ).toBe('1.3.0');
    // A clock that moved back must not freeze the cache.
    await read('2026-12-26T09:00:00.000Z', 'normal');
    expect(later.urls).toHaveLength(12);
    await read('2026-12-26T09:01:00.000Z', 'refresh');
    expect(later.urls).toHaveLength(18);
  });

  test('keeps the last answer while offline and does not retry at once', async () => {
    const { env } = makeEnv();
    const read = (now: string, fetchLatest: FetchLatest) =>
      readLatestVersions({ env, fetchLatest, now: at(now), policy: 'normal' });
    const claudeOffline = async (now: string) => {
      const { claude } = await read(now, offline);
      return claude;
    };
    expect(await claudeOffline('2026-12-26T12:00:00.000Z')).toEqual({
      checkedAt: null,
      version: null,
    });
    const back = vendor('2.0.0');
    await read('2026-12-26T12:10:00.000Z', back.fetchLatest);
    expect(back.urls).toHaveLength(0);
    await read('2026-12-26T12:16:00.000Z', back.fetchLatest);
    expect(back.urls).toHaveLength(6);
    expect(await claudeOffline('2026-12-27T12:00:00.000Z')).toEqual({
      checkedAt: '2026-12-26T12:16:00.000Z',
      version: '2.0.0',
    });
  });

  test('ignores error pages, odd versions, and a damaged or linked cache', async () => {
    const { cache, env } = makeEnv();
    const answers = [
      () => new Response('<html>', { status: 200 }),
      () => Response.json({ version: '9.9.9' }, { status: 500 }),
      () => Response.json({ tag_name: 'nightly', version: '1.0.0\u001B[31m' }),
    ];
    for (const answer of answers) {
      const latest = await readLatestVersions({
        env,
        fetchLatest: () => Promise.resolve(answer()),
        policy: 'refresh',
      });
      expect(
        Object.values(latest).every((entry) => entry.version === null)
      ).toBe(true);
    }
    writeFileSync(cache, '{"version":1,"entries":{"codex":');
    const elsewhere = `${cache}.target`;
    const cached = () => readLatestVersions({ env, policy: 'cached' });
    expect(await versionOf(cached(), 'codex')).toBeNull();
    writeCache(elsewhere, '7.0.0');
    rmSync(cache);
    symlinkSync(elsewhere, cache);
    expect(await versionOf(cached(), 'codex')).toBeNull();
    expect(readFileSync(elsewhere, 'utf-8')).toContain('7.0.0');
  });
});

describe('update surfaces (DIS-172)', () => {
  const runVersions = (env: Record<string, string>, args: string[]) =>
    Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, '..', 'bin', 'cli.ts'),
        'versions',
        ...args,
      ],
      {
        env: {
          ...env,
          DISPATCH_CONFIG_DIR: join(env.DISPATCH_STATE_DIR ?? '', 'config'),
          DISPATCH_NO_UPDATE_CHECK: '1',
          HOME: env.DISPATCH_STATE_DIR ?? '',
        },
        stderr: 'pipe',
        stdout: 'pipe',
      }
    );

  test('dispatch versions --json prints one JSON document and nothing else', () => {
    const { bin, cache, env } = makeEnv();
    fakeCli(bin, 'codex', 'echo "codex-cli 0.170.0"; echo noise >&2');
    writeCache(cache, '0.180.0');
    const result = runVersions(env, ['--json']);
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      clis: expect.arrayContaining([
        expect.objectContaining({ cli: 'codex', updateAvailable: true }),
        expect.objectContaining({ cli: 'agy', path: null }),
      ]),
      outdatedSessions: [],
    });
  });

  test('doctor names updates from the cache and says nothing when checks are off', async () => {
    const { bin, cache, env } = makeEnv();
    fakeCli(bin, 'codex', 'echo "codex-cli 0.170.0"');
    writeCache(cache, '0.180.0');
    const check = async (more: Record<string, string>) => {
      const report = await runDoctorChecks({ ...env, ...more }, bin);
      return report.checks.find(({ name }) => name === 'cli.updates');
    };
    const shown = await check({});
    expect(shown?.detail).toContain('codex 0.170.0 → 0.180.0');
    expect(await check({ DISPATCH_NO_UPDATE_CHECK: '1' })).toBeUndefined();
  });
});

describe('update reports (DIS-172)', () => {
  test('compares versions and stays unknown without both', () => {
    expect(isOlderVersion('0.9.0', '0.10.0')).toBe(true);
    expect(isOlderVersion('0.181.0-alpha.2', '0.180.0')).toBe(false);
    expect(isOlderVersion('1.0.0', '1.0.0')).toBe(false);
    expect(isOlderVersion(null, '1.0.0')).toBeNull();
    expect(isOlderVersion('1.0.0', null)).toBeNull();
    expect(describeUpdates([])).toBeNull();
  });

  test('names updates from the cache, and nothing when checks are off', async () => {
    const { bin, cache, env } = makeEnv();
    fakeCli(bin, 'codex', 'echo "codex-cli 0.170.0"');
    writeCache(cache, '0.180.0');
    expect(await readUpdateNotice(env, 'cached')).toBe(
      'Updates available: codex 0.170.0 → 0.180.0. Run `dispatch versions` for details.'
    );
    const quiet = { ...env, DISPATCH_NO_UPDATE_CHECK: '1' };
    expect(await readUpdateNotice(quiet)).toBeNull();
    // The command itself still answers, from the cache alone.
    const reports = await createCliVersions(quiet).report({ refresh: false });
    expect(reports.find(({ cli }) => cli === 'codex')).toMatchObject({
      installedVersion: '0.170.0',
      latestVersion: '0.180.0',
      updateAvailable: true,
    });
    expect(reports.find(({ cli }) => cli === 'rex')?.latestVersion).toBeNull();
  });
});
