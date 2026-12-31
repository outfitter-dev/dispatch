import type { UsageWindow } from './contract.js';
import { asObject, measured, missing, remainingFromUsed } from './window.js';

type Fields = Record<string, unknown>;
const names = ['primary', 'secondary', 'individual'] as const;
type Name = (typeof names)[number];

interface Reading {
  at: number;
  unknownAge: boolean;
  value: Fields | null;
}

export type CodexPool = Partial<Record<Name, Reading>>;

export interface CodexSnapshot {
  at: number;
  id: string;
  limits: Fields;
  pool: CodexPool;
}

const unchanged = (
  name: Name,
  prior: Fields | null,
  value: Fields | null
): boolean => {
  if (prior === null || value === null) {
    return prior === value;
  }
  const fields =
    name === 'individual'
      ? ['resets_at', 'remaining_percent', 'limit', 'unit', 'used']
      : ['resets_at', 'used_percent', 'window_minutes'];
  return fields.every((key) => prior[key] === value[key]);
};

// Token accounting can re-emit the session cache. Track the start of each
// unchanged run within this file before comparing observations across files.
// Codex carries individual spend forward even when changing the quota pool.
export const observeRollout = (events: CodexSnapshot[], cut: boolean): void => {
  const previous = new Map<string, Reading>();
  for (const { at, id, limits, pool } of events.toSorted(
    (a, b) => a.at - b.at
  )) {
    for (const name of names) {
      const key = name === 'individual' ? name : `${id}.${name}`;
      const raw = limits[name === 'individual' ? 'individual_limit' : name];
      const value = raw === null || raw === undefined ? null : asObject(raw);
      const prior = previous.get(key);
      const reading =
        prior && unchanged(name, prior.value, value)
          ? prior
          : { at, unknownAge: cut && !prior?.value, value };
      previous.set(key, reading);
      const selected = pool[name];
      if (!selected || reading.at >= selected.at) {
        pool[name] = reading;
      }
    }
  }
};

export const limitsFor = (
  now: number,
  id: string,
  pool?: CodexPool
): UsageWindow[] => {
  const windows: UsageWindow[] = [];
  for (const name of names) {
    const reading = pool?.[name];
    if (!reading?.value) {
      if (name !== 'individual') {
        windows.push(missing(name, id));
      }
      continue;
    }
    const { at, value, unknownAge } = reading;
    // The native unlimited snapshot has a compatibility percentage of 100.
    const unlimited = name === 'individual' && value.limit === 'unlimited';
    const remaining =
      name === 'individual'
        ? value.remaining_percent
        : remainingFromUsed(value.used_percent);
    windows.push(
      measured(now, name, id, {
        at,
        duration: value.window_minutes,
        remaining: unlimited ? null : remaining,
        reset: value.resets_at,
        unavailable: unknownAge ? 'unknown_age' : undefined,
        unlimited,
      })
    );
  }
  return windows;
};
