import type { HistoryEnv } from '../history/sources.js';
import { claudeUsage } from './claude.js';
import { codexUsage } from './codex.js';
import type { Provider, UsageProfile, UsageReport } from './contract.js';

export const reportUsage = (
  env: HistoryEnv,
  now: number,
  provider?: Provider
): UsageReport => {
  const profiles: UsageProfile[] = [];
  if (provider !== 'codex') {
    profiles.push(...claudeUsage(env, now));
  }
  if (provider !== 'claude') {
    profiles.push(codexUsage(env, now));
  }
  return { partial: profiles.some((p) => p.partial), profiles };
};
