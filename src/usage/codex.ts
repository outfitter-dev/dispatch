import { createHash } from 'node:crypto';
import { closeSync, fstatSync, readSync } from 'node:fs';

import { fileInfo } from '../history/page.js';
import { discoverHistory, openHistorySource } from '../history/sources.js';
import type { HistoryEnv, HistorySource } from '../history/sources.js';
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

const maxBytes = 128 * 1024;
const maxFiles = 8;
const maxGroups = 16;

const tail = (env: HistoryEnv, source: HistorySource) => {
  const fd = openHistorySource(env, source);
  try {
    const { size } = fstatSync(fd);
    // Read the preceding byte too so a record exactly on the boundary survives.
    const length = Math.min(maxBytes + 1, size);
    const data = Buffer.alloc(length);
    if (readSync(fd, data, 0, length, size - length) !== length) {
      throw new Error('Unavailable rollout');
    }
    const lines = data.toString('utf-8').split('\n');
    if (size > maxBytes) {
      lines.shift();
    }
    return { lines, partial: size > maxBytes };
  } finally {
    closeSync(fd);
  }
};

interface Snapshot {
  at: number;
  limits: Record<string, unknown>;
}
const bucket = (raw: unknown): string => {
  if (raw === undefined || raw === null || raw === 'codex') {
    return 'codex';
  }
  if (raw === 'review' || raw === 'codex_review') {
    return raw;
  }
  // Keep distinct pools separate without returning arbitrary labels or IDs.
  if (typeof raw !== 'string' || raw.trim() === '') {
    return '';
  }
  return `pool-${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`;
};

const collect = (
  line: string,
  now: number,
  groups: Map<string, Snapshot>
): boolean => {
  if (!line.trim()) {
    return true;
  }
  let record: Record<string, unknown>;
  try {
    record = asObject(JSON.parse(line));
  } catch {
    return false;
  }
  const payload = asObject(record.payload);
  if (
    record.type !== 'event_msg' ||
    payload.type !== 'token_count' ||
    payload.rate_limits === undefined ||
    payload.rate_limits === null
  ) {
    return true;
  }
  const limits = asObject(payload.rate_limits);
  const at = asTime(record.timestamp);
  const id = bucket(limits.limit_id);
  if (
    at === null ||
    at > now ||
    !id ||
    (!groups.has(id) && groups.size >= maxGroups)
  ) {
    return false;
  }
  const previous = groups.get(id);
  if (!previous || at >= previous.at) {
    groups.set(id, { at, limits });
  }
  return true;
};

const observations = (env: HistoryEnv, now: number) => {
  const groups = new Map<string, Snapshot>();
  if (!env.CODEX_HOME && !env.HOME) {
    return { groups, partial: true };
  }
  const found = discoverHistory(env, 'codex');
  const recent = found.sources
    .map((source) => ({
      modified: fileInfo(source.path)?.modifiedAt ?? '',
      source,
    }))
    .toSorted((a, b) => b.modified.localeCompare(a.modified));
  let partial = found.incomplete || recent.length > maxFiles;
  for (const { source } of recent.slice(0, maxFiles)) {
    try {
      const page = tail(env, source);
      partial ||= page.partial;
      for (const line of page.lines) {
        if (!collect(line, now, groups)) {
          partial = true;
        }
      }
    } catch {
      partial = true;
    }
  }
  return { groups, partial };
};

const limitsFor = (
  now: number,
  id: string,
  snapshot?: Snapshot
): UsageWindow[] => {
  const windows: UsageWindow[] = [];
  const data = snapshot?.limits ?? {};
  for (const name of ['primary', 'secondary', 'individual'] as const) {
    const raw = data[name === 'individual' ? 'individual_limit' : name];
    if (raw === undefined || raw === null) {
      if (name !== 'individual') {
        windows.push(missing(name, id));
      }
      continue;
    }
    const value = asObject(raw);
    const used = value.used_percent;
    // Codex allows genuine overage. Negative and nonnumeric data stay unknown.
    const remaining = remainingFromUsed(used);
    windows.push(
      measured(now, name, id, {
        at: snapshot?.at ?? null,
        duration: value.window_minutes,
        remaining: name === 'individual' ? value.remaining_percent : remaining,
        reset: value.resets_at,
      })
    );
  }
  return windows;
};

export const codexUsage = (env: HistoryEnv, now: number): UsageProfile => {
  const { groups, partial } = observations(env, now);
  const windows = limitsFor(now, 'codex', groups.get('codex'));
  for (const id of [...groups.keys()].toSorted()) {
    if (id !== 'codex') {
      windows.push(...limitsFor(now, id, groups.get(id)));
    }
  }
  return {
    partial: partial || windows.some(partialWindow),
    profile: profileName(env, 'codex'),
    provider: 'codex',
    source: 'codex_rollout',
    windows,
  };
};
