import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { reportUsage } from '../src/usage/report.js';

const now = Date.parse('2026-12-31T17:00:00Z');
const fetchedAtMs = now - 30_000;
const resets_at = '2026-12-31T20:59:59.987654+00:00';
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});
const fixture = (used: number, profile = 'synthetic') => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-claude-usage-'));
  roots.push(home);
  const path = join(home, '.claude.json');
  const data = {
    cachedUsageUtilization: {
      accountUuid: profile,
      fetchedAtMs,
      utilization: {
        five_hour: { resets_at, utilization: used },
        seven_day: { resets_at, utilization: 45.5 },
      },
    },
    oauthAccount: { accountUuid: profile, emailAddress: 'private.invalid' },
    unrelated: 'never return this',
  };
  writeFileSync(path, JSON.stringify(data));
  return { data, home, path };
};
test('local Claude cache reports two windows per selected profile and never emits private metadata', () => {
  const first = fixture(26.5);
  const second = fixture(87, 'second');
  const read = (root?: string) =>
    reportUsage({ CLAUDE_CONFIG_DIR: root, HOME: first.home }, now, 'claude');
  const report = read();
  expect(report).toMatchObject({
    partial: false,
    profiles: [
      {
        profile: 'default',
        provider: 'claude',
        source: 'claude_cache',
        windows: [
          {
            name: 'five_hour',
            observedAt: new Date(fetchedAtMs).toISOString(),
            remainingPercent: 73.5,
            resetsAt: '2026-12-31T20:59:59.987Z',
            status: 'fresh',
          },
          { name: 'seven_day', remainingPercent: 54.5 },
        ],
      },
    ],
  });
  const other = read(second.home);
  expect(other.profiles[0]?.profile).not.toBe('default');
  expect(other.profiles[0]?.windows[0]?.remainingPercent).toBe(13);
  for (const raw of [
    'private.invalid',
    'never return this',
    first.home,
    'synthetic',
  ]) {
    expect(JSON.stringify(report)).not.toContain(raw);
  }
  expect(readFileSync(first.path, 'utf-8')).toBe(JSON.stringify(first.data));
  expect(readFileSync(second.path, 'utf-8')).toBe(JSON.stringify(second.data));
});

test('a stale or expired cache preserves the old reading separately, mismatch or missing account stays unknown', () => {
  const f = fixture(19);
  const read = () =>
    reportUsage({ HOME: f.home }, now, 'claude').profiles[0]?.windows[0];
  const cache = f.data.cachedUsageUtilization;
  for (const [stamp, reason] of [
    [now - 16 * 60_000, 'too_old'],
    [now + 60_000, 'invalid'],
  ] as const) {
    writeFileSync(
      f.path,
      JSON.stringify({
        ...f.data,
        cachedUsageUtilization: { ...cache, fetchedAtMs: stamp },
      })
    );
    expect(read()).toMatchObject({ reason, remainingPercent: null });
  }
  for (const accountUuid of ['other', null, '']) {
    writeFileSync(
      f.path,
      JSON.stringify({ ...f.data, oauthAccount: { accountUuid } })
    );
    expect(read()).toMatchObject({
      lastObservedRemainingPercent: null,
      remainingPercent: null,
      status: 'unavailable',
    });
  }
  writeFileSync(
    f.path,
    JSON.stringify(f.data).replace(resets_at, '2026-12-31T16:59:59Z')
  );
  expect(read()).toMatchObject({
    lastObservedRemainingPercent: 81,
    reason: 'expired',
    remainingPercent: null,
    status: 'stale',
  });
});

test('Claude limit arrays provide scoped percentages without arbitrary labels or extra spend data', () => {
  const f = fixture(19);
  const limits = [
    { kind: 'session', percent: 90, resets_at },
    { kind: 'weekly_all', percent: 39, resets_at },
    {
      kind: 'weekly_scoped',
      percent: 88,
      resets_at,
      scope: { model: { display_name: 'private label' } },
    },
  ];
  const cache = {
    ...f.data.cachedUsageUtilization,
    utilization: { extra_usage: { used_credits: 4321 }, limits },
  };
  writeFileSync(
    f.path,
    JSON.stringify({ ...f.data, cachedUsageUtilization: cache })
  );
  const report = reportUsage({ HOME: f.home }, now, 'claude');
  expect(report.profiles[0]?.windows.map((w) => w.remainingPercent)).toEqual([
    10, 61, 12,
  ]);
  expect(JSON.stringify(report)).not.toContain('private label');
  expect(JSON.stringify(report)).not.toContain('4321');
});

test('the native cache is bounded, symlink-safe and isolated from a different configured root', () => {
  const f = fixture(23);
  const other = join(f.home, 'another-profile');
  mkdirSync(other);
  const env = { CLAUDE_CONFIG_DIR: other, HOME: f.home };
  const read = () => reportUsage(env, now, 'claude').profiles[0]?.windows[0];
  expect(read()?.remainingPercent).toBeNull();
  writeFileSync(
    join(other, '.claude.json'),
    JSON.stringify(f.data) + ' '.repeat(4 * 1024 * 1024)
  );
  expect(read()?.remainingPercent).toBeNull();
  const second = join(f.home, 'link');
  mkdirSync(second);
  symlinkSync(f.path, join(second, '.claude.json'));
  expect(
    reportUsage({ ...env, CLAUDE_CONFIG_DIR: second }, now, 'claude')
      .profiles[0]?.windows[0]?.remainingPercent
  ).toBeNull();
});
