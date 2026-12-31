import { createHash } from 'node:crypto';
import { closeSync, fstatSync, readSync } from 'node:fs';

import { fileInfo } from '../history/page.js';
import { discoverHistory, openHistorySource } from '../history/sources.js';
import type { HistoryEnv, HistorySource } from '../history/sources.js';
import type { UsageProfile } from './contract.js';
import { limitsFor, observeRollout } from './codex-windows.js';
import type { CodexPool, CodexSnapshot } from './codex-windows.js';
import { asObject, asTime, partialWindow, profileName } from './window.js';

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
  groups: Map<string, CodexPool>,
  events: CodexSnapshot[]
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
  const pool = groups.get(id) ?? {};
  groups.set(id, pool);
  events.push({ at, id, limits, pool });
  return true;
};

const observations = (env: HistoryEnv, now: number) => {
  const groups = new Map<string, CodexPool>();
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
      const events: CodexSnapshot[] = [];
      let cut = page.partial;
      for (const line of page.lines) {
        if (!collect(line, now, groups, events)) {
          cut = true;
        }
      }
      partial ||= cut;
      observeRollout(events, cut);
    } catch {
      partial = true;
    }
  }
  return { groups, partial };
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
