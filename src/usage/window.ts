import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import { physicalPath } from '../history/sources.js';
import type { HistoryEnv } from '../history/sources.js';
import type { Provider, UsageWindow } from './contract.js';

export const asObject = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const profileName = (env: HistoryEnv, provider: Provider): string => {
  const home = env.HOME ?? '';
  const standard = provider === 'claude' ? home : join(home, '.codex');
  const selected = (
    provider === 'claude' ? env.CLAUDE_CONFIG_DIR : env.CODEX_HOME
  )?.trim();
  if (!selected || physicalPath(standard) === physicalPath(selected)) {
    return 'default';
  }
  return `configured-${createHash('sha256').update(physicalPath(selected)).digest('hex').slice(0, 12)}`;
};

const iso = z.iso.datetime({ offset: true });
export const asTime = (value: unknown): number | null => {
  if (typeof value !== 'string' || !iso.safeParse(value).success) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

export const missing = (
  name: UsageWindow['name'],
  limitId: string,
  reason: UsageWindow['reason'] = 'missing'
): UsageWindow => ({
  durationMinutes: null,
  lastObservedRemainingPercent: null,
  limitId,
  name,
  observedAt: null,
  reason,
  remainingPercent: null,
  resetsAt: null,
  status: 'unavailable',
});

export const remainingFromUsed = (used: unknown): number | null =>
  typeof used === 'number' && Number.isFinite(used) && used >= 0
    ? Math.max(0, 100 - used)
    : null;

export const partialWindow = (window: UsageWindow): boolean =>
  window.status === 'unavailable' ||
  window.status === 'stale' ||
  window.resetsAt === null;

interface Evidence {
  at: number | null;
  remaining: unknown;
  reset: unknown;
  duration: unknown;
  unavailable?: 'unattributed' | 'withdrawn' | 'unknown_age' | undefined;
  unlimited?: boolean;
}

const measurement = z.object({
  at: z.number().int().nonnegative(),
  duration: z.number().int().positive().nullish(),
  remaining: z.number().min(0).max(100).nullable(),
  reset: z
    .union([
      z
        .number()
        .int()
        .nonnegative()
        .max(253_402_300_799)
        .transform((seconds) => seconds * 1000),
      iso.transform((value) => Date.parse(value)),
    ])
    .nullish(),
});

// Freshness belongs to this observation, never to a file mtime or to another
// window in the same capture. A reset invalidates even a recent estimate.
export const measured = (
  now: number,
  name: UsageWindow['name'],
  limitId: string,
  evidence: Evidence
): UsageWindow => {
  const result = measurement.safeParse(evidence);
  if (
    !result.success ||
    result.data.at > now ||
    (result.data.remaining === null && !evidence.unlimited)
  ) {
    return missing(name, limitId, 'invalid');
  }
  const { at, remaining, duration } = result.data;
  const { unavailable } = evidence;
  const reset = result.data.reset ?? null;
  const resetsAt = reset === null ? null : new Date(reset).toISOString();
  let reason: UsageWindow['reason'] = unavailable ?? null;
  let status: UsageWindow['status'] = unavailable ? 'unavailable' : 'fresh';
  if (reset !== null && reset <= now) {
    reason = 'expired';
    status = 'stale';
  } else if (now - at > 15 * 60_000) {
    reason = 'too_old';
    status = 'stale';
  } else if (evidence.unlimited && !unavailable) {
    status = 'unlimited';
  }
  return {
    durationMinutes: duration ?? null,
    lastObservedRemainingPercent: evidence.unlimited ? null : remaining,
    limitId,
    name,
    observedAt: new Date(at).toISOString(),
    reason,
    remainingPercent: status === 'fresh' ? remaining : null,
    resetsAt,
    status,
  };
};
