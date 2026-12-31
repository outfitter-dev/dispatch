import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { reportUsage } from '../src/usage/report.js';

const now = Date.parse('2026-12-31T17:00:00Z');
const current = new Date(now - 60_000).toISOString();
const old = new Date(now - 16 * 60_000).toISOString();
const reset = Math.floor(now / 1000) + 7200;
const native = '018f1f04-95d1-7b31-b90f-fdfb913ad911';
const signature = `sha256:${createHash('sha256').update(native).digest('hex').slice(0, 24)}`;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});
const setup = () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-usage-test-'));
  roots.push(home);
  const env = {
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    DISPATCH_HOME: join(home, '.dispatch'),
    HOME: home,
  };
  const sessions = join(env.CODEX_HOME, 'sessions');
  const projects = join(env.CLAUDE_CONFIG_DIR, 'projects', '-fixture');
  const legacy = join(env.DISPATCH_HOME, 'providers', 'claude');
  for (const path of [sessions, projects, legacy]) {
    mkdirSync(path, { recursive: true });
  }
  const codex = join(sessions, `rollout-2026-12-31T16-00-00-${native}.jsonl`);
  const snapshot = join(legacy, 'statusline.json');
  const transcript = join(projects, `${native}.jsonl`);
  return { codex, env, snapshot, transcript };
};
const event = (timestamp: string, rate_limits: unknown) =>
  `${JSON.stringify({
    payload: { info: { total_tokens: 5000 }, rate_limits, type: 'token_count' },
    timestamp,
    type: 'event_msg',
  })}\n`;
const primary = { resets_at: reset, used_percent: 23.5, window_minutes: 300 };
const legacySnapshot = (rate_limits: unknown, available = true) =>
  JSON.stringify({
    observed_at: current,
    rate_limits,
    rate_limits_available: available,
    schema_version: 1,
    session_fingerprint: signature,
  });
const five = { observed_at: current, resets_at: reset, used_percentage: 30 };

test('missing evidence has stable, explicit unknown windows without any account inference', () => {
  const { env } = setup();
  const report = reportUsage(env, now);
  expect(report.partial).toBe(true);
  expect(report.profiles.map((p) => p.provider)).toEqual(['claude', 'codex']);
  for (const profile of report.profiles) {
    expect(profile.profile).toBeTruthy();
    expect(profile.windows).toHaveLength(2);
    for (const window of profile.windows) {
      expect(window).toMatchObject({
        lastObservedRemainingPercent: null,
        observedAt: null,
        remainingPercent: null,
        resetsAt: null,
        status: 'unavailable',
      });
    }
  }
});

test('Codex reads the latest quota event by event time, handles real exhaustion and never substitutes token counts', () => {
  const f = setup();
  writeFileSync(
    f.codex,
    event(current, {
      primary,
      secondary: {
        resets_at: reset + 200,
        used_percent: 103.75,
        window_minutes: 10_080,
      },
    }) +
      event(old, { primary: { ...primary, used_percent: 0 } }) +
      event(current, null)
  );
  const report = reportUsage(f.env, now, 'codex');
  expect(report.profiles).toHaveLength(1);
  expect(report.profiles[0]?.windows).toMatchObject([
    {
      durationMinutes: 300,
      name: 'primary',
      observedAt: current,
      remainingPercent: 76.5,
      resetsAt: new Date(reset * 1000).toISOString(),
      status: 'fresh',
    },
    {
      durationMinutes: 10_080,
      name: 'secondary',
      remainingPercent: 0,
      status: 'fresh',
    },
  ]);
  writeFileSync(f.codex, event(current, null));
  expect(
    reportUsage(f.env, now, 'codex').profiles[0]?.windows[0]?.remainingPercent
  ).toBeNull();
});

test('stale, reset, absent and malformed windows cannot masquerade as current percentages', () => {
  const f = setup();
  const first = () => reportUsage(f.env, now, 'codex').profiles[0]?.windows[0];
  writeFileSync(f.codex, event(old, { primary }));
  utimesSync(f.codex, new Date(now), new Date(now));
  expect(first()).toMatchObject({
    lastObservedRemainingPercent: 76.5,
    observedAt: old,
    remainingPercent: null,
    status: 'stale',
  });
  writeFileSync(
    f.codex,
    event(current, { primary: { ...primary, resets_at: now / 1000 } })
  );
  expect(first()).toMatchObject({ remainingPercent: null, status: 'stale' });
  for (const value of [false, -0.01, '22', null]) {
    writeFileSync(
      f.codex,
      event(current, { primary: { ...primary, used_percent: value } })
    );
    expect(first()).toMatchObject({
      remainingPercent: null,
      status: 'unavailable',
    });
  }
  writeFileSync(
    f.codex,
    event(new Date(now + 86_400_000).toISOString(), { primary })
  );
  expect(first()).toMatchObject({
    remainingPercent: null,
    status: 'unavailable',
  });
  writeFileSync(
    f.codex,
    `malformed\n${event(current, {
      primary: { ...primary, resets_at: reset * 1000 },
    })}`
  );
  expect(first()?.remainingPercent).toBeNull();
});

test('the bounded Codex tail keeps allowance groups separate and excludes transcript text', () => {
  const f = setup();
  writeFileSync(
    f.codex,
    `${'x'.repeat(1024 * 1024)}\n${event(current, {
      limit_id: 'codex',
      limit_name: 'secret label',
      primary,
    })}${event(current, {
      limit_id: 'review',
      primary: { ...primary, used_percent: 50 },
    })}{"type":`
  );
  const report = reportUsage(f.env, now, 'codex');
  const windows = report.profiles[0]?.windows ?? [];
  expect(
    windows.find((w) => w.limitId === 'codex' && w.name === 'primary')
      ?.lastObservedRemainingPercent
  ).toBe(76.5);
  expect(
    windows.find((w) => w.limitId === 'review' && w.name === 'primary')
      ?.lastObservedRemainingPercent
  ).toBe(50);
  expect(windows.every((w) => w.remainingPercent === null)).toBe(true);
  expect(report.partial).toBe(true);
  expect(JSON.stringify(report)).not.toContain('secret label');
});

test('a shared legacy Claude capture stays unattributed even if a matching session exists', () => {
  const f = setup();
  writeFileSync(f.transcript, 'do not read or expose the transcript');
  writeFileSync(
    f.snapshot,
    legacySnapshot({
      five_hour: five,
      seven_day: { ...five, observed_at: old, used_percentage: 62.75 },
    })
  );
  const report = reportUsage(f.env, now, 'claude');
  expect(
    report.profiles[0]?.windows.every((w) => w.remainingPercent === null)
  ).toBe(true);
  const historical = report.profiles.find((p) => p.profile === 'unattributed');
  expect(historical?.windows.find((w) => w.name === 'five_hour')).toMatchObject(
    {
      lastObservedRemainingPercent: 70,
      remainingPercent: null,
      status: 'unavailable',
    }
  );
  expect(historical?.windows.find((w) => w.name === 'seven_day')).toMatchObject(
    {
      lastObservedRemainingPercent: 37.25,
      observedAt: old,
      remainingPercent: null,
      status: 'stale',
    }
  );
  expect(JSON.stringify(report)).not.toContain(signature);
  expect(JSON.stringify(report)).not.toContain(f.env.HOME);
});

test('a shared legacy snapshot never becomes a second Claude profile or a current figure after availability is withdrawn', () => {
  const f = setup();
  writeFileSync(f.transcript, '{}');
  writeFileSync(f.snapshot, legacySnapshot({ five_hour: five }));
  const second = { ...f.env, CLAUDE_CONFIG_DIR: join(f.env.HOME, 'other') };
  const otherProject = join(second.CLAUDE_CONFIG_DIR, 'projects', '-same');
  mkdirSync(otherProject, { recursive: true });
  writeFileSync(join(otherProject, `${native}.jsonl`), '{}');
  const report = reportUsage(second, now, 'claude');
  expect(report.profiles[0]?.profile).not.toBe('default');
  expect(report.profiles[0]?.windows[0]?.remainingPercent).toBeNull();
  expect(
    report.profiles.find((p) => p.profile === 'unattributed')?.windows[0]
  ).toMatchObject({ lastObservedRemainingPercent: 70, remainingPercent: null });
  writeFileSync(f.snapshot, legacySnapshot({ five_hour: five }, false));
  expect(
    reportUsage(f.env, now, 'claude').profiles[0]?.windows[0]?.remainingPercent
  ).toBeNull();
});

test('profile selection does not fall back to the default path, follow links or accept oversized snapshots', () => {
  const f = setup();
  writeFileSync(f.codex, event(current, { primary }));
  const selected = { ...f.env, CODEX_HOME: join(f.env.HOME, 'other') };
  symlinkSync(f.env.CODEX_HOME, selected.CODEX_HOME);
  const report = reportUsage(selected, now, 'codex');
  expect(report.profiles[0]?.profile).not.toBe('default');
  expect(report.profiles[0]?.windows[0]?.remainingPercent).toBeNull();
  writeFileSync(f.transcript, '{}');
  const valid = legacySnapshot({ five_hour: five });
  for (const content of [
    valid + ' '.repeat(65_536),
    valid.replace('"schema_version":1', '"schema_version":2'),
    '{',
  ]) {
    writeFileSync(f.snapshot, content);
    expect(
      reportUsage(f.env, now, 'claude').profiles[0]?.windows[0]
        ?.remainingPercent
    ).toBeNull();
  }
});

test('a quota record exactly at the bounded tail boundary is retained', () => {
  const f = setup();
  const observation = event(current, { primary });
  const rest = ' '.repeat(128 * 1024 - Buffer.byteLength(observation));
  writeFileSync(f.codex, `older-record\n${observation}${rest}`);
  expect(
    reportUsage(f.env, now, 'codex').profiles[0]?.windows[0]
  ).toMatchObject({
    lastObservedRemainingPercent: 76.5,
    reason: 'unknown_age',
    remainingPercent: null,
    status: 'unavailable',
  });
});

test('additional client directories have stable, distinct labels and no cross-profile fallback', () => {
  const f = setup();
  writeFileSync(f.codex, event(current, { primary }));
  const other = join(f.env.HOME, 'work', 'codex');
  const sessions = join(other, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const file = join(sessions, `rollout-2026-12-31T16-10-00-${native}.jsonl`);
  writeFileSync(
    file,
    event(current, {
      individual_limit: { remaining_percent: 24, resets_at: reset },
      primary: { ...primary, used_percent: 82 },
    })
  );
  const env = { ...f.env, CODEX_HOME: other };
  const work = reportUsage(env, now, 'codex');
  expect(work.profiles[0]?.profile).toMatch(/^configured-[a-f0-9]{12}$/u);
  expect(work.profiles[0]?.windows[0]?.remainingPercent).toBe(18);
  expect(work.profiles[0]?.windows[2]).toMatchObject({
    name: 'individual',
    remainingPercent: 24,
    resetsAt: new Date(reset * 1000).toISOString(),
  });
  expect(reportUsage(env, now, 'codex')).toEqual(work);
  expect(
    reportUsage(f.env, now, 'codex').profiles[0]?.windows[0]?.remainingPercent
  ).toBe(76.5);
  expect(JSON.stringify(work)).not.toContain(other);
});

test('older Claude windows from a different sub-millisecond capture remain unassigned', () => {
  const f = setup();
  writeFileSync(f.transcript, '{}');
  const prior = legacySnapshot({
    five_hour: { ...five, observed_at: '2026-12-31T16:59:00.000012Z' },
  });
  writeFileSync(
    f.snapshot,
    prior.replace(current, '2026-12-31T16:59:00.000678Z')
  );
  expect(
    reportUsage(f.env, now, 'claude').profiles[0]?.windows[0]?.remainingPercent
  ).toBeNull();
});

test('missing reset timestamps stay unknown and a symlinked Claude snapshot cannot supply a reading', () => {
  const f = setup();
  writeFileSync(f.codex, event(current, { primary: { used_percent: 75 } }));
  expect(reportUsage(f.env, now, 'codex')).toMatchObject({
    partial: true,
    profiles: [
      {
        windows: [
          { remainingPercent: 25, resetsAt: null },
          { status: 'unavailable' },
        ],
      },
    ],
  });
  writeFileSync(f.transcript, '{}');
  const elsewhere = join(f.env.HOME, 'other.json');
  writeFileSync(elsewhere, legacySnapshot({ five_hour: five }));
  symlinkSync(elsewhere, f.snapshot);
  expect(
    reportUsage(f.env, now, 'claude').profiles[0]?.windows[0]?.remainingPercent
  ).toBeNull();
});

test('a crowded old Codex directory cannot consume discovery before newer dates', () => {
  const f = setup();
  const early = join(f.env.CODEX_HOME, 'sessions', '2025', '01', '01');
  const latest = join(f.env.CODEX_HOME, 'sessions', '2026', '12', '31');
  mkdirSync(early, { recursive: true });
  mkdirSync(latest, { recursive: true });
  for (let i = 0; i < 2050; i += 1) {
    writeFileSync(join(early, `unrelated-${i}`), '');
  }
  const filename = `rollout-2026-12-31T16-10-00-${native}.jsonl`;
  writeFileSync(join(latest, filename), event(current, { primary }));
  const report = reportUsage(f.env, now, 'codex');
  expect(report.partial).toBe(true);
  expect(report.profiles[0]?.windows[0]?.remainingPercent).toBe(76.5);
});

const individual = {
  limit: '100',
  remaining_percent: 60,
  resets_at: reset,
  unit: 'credit',
  used: '40',
};

test('a token update cannot renew a replayed window or carried spend allowance', () => {
  const f = setup();
  const original = {
    individual_limit: individual,
    primary,
    secondary: primary,
  };
  writeFileSync(f.codex, event(old, original) + event(current, original));
  const read = () => reportUsage(f.env, now, 'codex').profiles[0]?.windows;
  const replayed = read();
  expect(replayed).toHaveLength(3);
  for (const window of replayed ?? []) {
    expect(window).toMatchObject({
      observedAt: old,
      remainingPercent: null,
      status: 'stale',
    });
  }
  writeFileSync(
    f.codex,
    event(old, original) +
      event(current, { ...original, primary: { ...primary, used_percent: 32 } })
  );
  expect(read()).toMatchObject([
    { observedAt: current, remainingPercent: 68, status: 'fresh' },
    { observedAt: old, remainingPercent: null, status: 'stale' },
    {
      name: 'individual',
      observedAt: old,
      remainingPercent: null,
      status: 'stale',
    },
  ]);
  writeFileSync(
    f.codex,
    event(old, original) + event(current, { ...original, limit_id: 'review' })
  );
  expect(
    read()?.find((w) => w.name === 'individual' && w.limitId === 'review')
  ).toMatchObject({
    observedAt: old,
    remainingPercent: null,
    status: 'stale',
  });
});

test('a replay from one rollout cannot replace a later change in another', () => {
  const f = setup();
  const other = f.codex
    .replace('16-00-00', '16-10-00')
    .replace('911.jsonl', '912.jsonl');
  const changed = new Date(now - 120_000).toISOString();
  writeFileSync(f.codex, event(old, { primary }) + event(current, { primary }));
  writeFileSync(
    other,
    event(changed, { primary: { ...primary, used_percent: 67 } })
  );
  expect(
    reportUsage(f.env, now, 'codex').profiles[0]?.windows[0]
  ).toMatchObject({
    observedAt: changed,
    remainingPercent: 33,
    status: 'fresh',
  });
});

test('the start of a cut rollout stays uncertain until each window changes', () => {
  const f = setup();
  const truncated = `${'x'.repeat(160 * 1024)}\n`;
  const original = { primary, secondary: primary };
  writeFileSync(
    f.codex,
    truncated +
      event(old, original) +
      event(current, {
        ...original,
        primary: { ...primary, resets_at: reset + 60 },
      })
  );
  expect(reportUsage(f.env, now, 'codex').profiles[0]?.windows).toMatchObject([
    { observedAt: current, remainingPercent: 76.5, status: 'fresh' },
    { observedAt: old, remainingPercent: null, status: 'stale' },
  ]);
});

test('unlimited individual spend has no numeric percentage, including the native 100 placeholder', () => {
  const f = setup();
  writeFileSync(
    f.codex,
    event(current, {
      individual_limit: {
        ...individual,
        limit: 'unlimited',
        remaining_percent: 100,
      },
      primary,
    })
  );
  expect(
    reportUsage(f.env, now, 'codex').profiles[0]?.windows[2]
  ).toMatchObject({
    lastObservedRemainingPercent: null,
    name: 'individual',
    observedAt: current,
    remainingPercent: null,
    status: 'unlimited',
  });
  expect(
    reportUsage(f.env, now + 16 * 60_000, 'codex').profiles[0]?.windows[2]
  ).toMatchObject({
    lastObservedRemainingPercent: null,
    remainingPercent: null,
    status: 'stale',
  });
});
