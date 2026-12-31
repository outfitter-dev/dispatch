import { closeSync, fstatSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { openLocalFile, physicalPath } from '../history/sources.js';
import type { HistoryEnv } from '../history/sources.js';
import type { UsageProfile, UsageWindow } from './contract.js';
import {
  asObject,
  asTime,
  measured,
  missing,
  partialWindow,
  profileName,
  remainingFromUsed,
} from './window.js';

type Fields = Record<string, unknown>;
const names = ['five_hour', 'seven_day'] as const;

const readArtifact = (path: string, maxBytes: number): Fields => {
  if (!isAbsolute(path)) {
    return {};
  }
  try {
    const fd = openLocalFile(physicalPath(path));
    try {
      const { size } = fstatSync(fd);
      if (size > maxBytes) {
        return {};
      }
      const bytes = Buffer.alloc(size);
      if (
        readSync(fd, bytes, 0, size, 0) !== size ||
        fstatSync(fd).size !== size
      ) {
        return {};
      }
      return asObject(JSON.parse(bytes.toString('utf-8')));
    } finally {
      closeSync(fd);
    }
  } catch {
    // State files may contain unrelated private configuration. Never emit
    // raw parse errors, input values or paths.
    return {};
  }
};

const legacy = (env: HistoryEnv, now: number): UsageProfile[] => {
  const base = env.DISPATCH_HOME?.trim() || join(env.HOME ?? '', '.dispatch');
  const snapshot = readArtifact(
    join(base, 'providers', 'claude', 'statusline.json'),
    65_536
  );
  const at = asTime(snapshot.observed_at);
  if (
    snapshot.schema_version !== 1 ||
    at === null ||
    at > now ||
    typeof snapshot.rate_limits_available !== 'boolean'
  ) {
    return [];
  }
  const limits = asObject(snapshot.rate_limits);
  const windows: UsageWindow[] = [];
  // Python merged windows across profiles. Even matching session IDs can
  // appear in multiple directories, so none of this evidence is assignable.
  for (const name of names) {
    if (limits[name] === null || limits[name] === undefined) {
      continue;
    }
    const value = asObject(limits[name]);
    const used = value.used_percentage;
    windows.push(
      measured(now, name, 'claude', {
        at: asTime(value.observed_at),
        duration: name === 'five_hour' ? 300 : 10_080,
        remaining: typeof used === 'number' ? 100 - used : null,
        reset: value.resets_at,
        unavailable: snapshot.rate_limits_available
          ? 'unattributed'
          : 'withdrawn',
      })
    );
  }
  return windows.length
    ? [
        {
          partial: true,
          profile: 'unattributed',
          provider: 'claude',
          source: 'claude_statusline',
          windows,
        },
      ]
    : [];
};

const cacheWindows = (
  usage: Fields,
  at: number | null,
  now: number
): UsageWindow[] => {
  const listed = Array.isArray(usage.limits)
    ? usage.limits.slice(0, 16).map(asObject)
    : [];
  const windows = names.map((name) => {
    const kind = name === 'five_hour' ? 'session' : 'weekly_all';
    const entry = listed.find((row) => row.kind === kind);
    const row = entry ?? asObject(usage[name]);
    if (!Object.keys(row).length) {
      return missing(name, 'claude');
    }
    const used = entry
      ? (row.percent_precise ?? row.percent)
      : (row.utilization_precise ?? row.utilization);
    return measured(now, name, 'claude', {
      at,
      duration: name === 'five_hour' ? 300 : 10_080,
      remaining: remainingFromUsed(used),
      reset: row.resets_at,
    });
  });
  let index = 0;
  for (const row of listed) {
    if (row.kind !== 'weekly_scoped') {
      continue;
    }
    index += 1;
    // Only known family labels are safe to echo from an untrusted cache.
    const label = asObject(asObject(row.scope).model).display_name;
    const family =
      typeof label === 'string'
        ? /^(opus|sonnet|haiku|fable)\b/iu.exec(label)?.[1]?.toLowerCase()
        : null;
    windows.push(
      measured(now, 'seven_day', family ?? `weekly-${String(index)}`, {
        at,
        duration: 10_080,
        remaining: remainingFromUsed(row.percent_precise ?? row.percent),
        reset: row.resets_at,
      })
    );
  }
  return windows;
};

export const claudeUsage = (env: HistoryEnv, now: number): UsageProfile[] => {
  const base = env.CLAUDE_CONFIG_DIR?.trim() || env.HOME || '';
  const state = readArtifact(join(base, '.claude.json'), 4 * 1024 * 1024);
  const cached = asObject(state.cachedUsageUtilization);
  const account = asObject(state.oauthAccount).accountUuid;
  const present = Object.keys(cached).length > 0;
  const matches =
    typeof account === 'string' &&
    account.trim() !== '' &&
    cached.accountUuid === account;
  const at = typeof cached.fetchedAtMs === 'number' ? cached.fetchedAtMs : null;
  const usage = asObject(cached.utilization);
  const windows =
    present && matches
      ? cacheWindows(usage, at, now)
      : names.map((name) =>
          missing(name, 'claude', present ? 'account_mismatch' : 'missing')
        );
  const profile: UsageProfile = {
    partial:
      windows.some(partialWindow) ||
      (Array.isArray(usage.limits) && usage.limits.length > 16),
    profile: profileName(env, 'claude'),
    provider: 'claude',
    source: 'claude_cache',
    windows,
  };
  return present ? [profile] : [profile, ...legacy(env, now)];
};
