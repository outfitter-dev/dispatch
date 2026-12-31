import { z } from 'zod';

const percent = z.number().min(0).max(100).nullable();
const provider = z.enum(['claude', 'codex']);
const usageWindow = z.object({
  durationMinutes: z.number().int().positive().nullable(),
  lastObservedRemainingPercent: percent,
  limitId: z.string(),
  name: z.enum([
    'primary',
    'secondary',
    'individual',
    'five_hour',
    'seven_day',
  ]),
  observedAt: z
    .string()
    .nullable()
    .describe(
      'First local observation of this reading. Provider measurement time can be unknown.'
    ),
  reason: z
    .enum([
      'missing',
      'invalid',
      'expired',
      'too_old',
      'unknown_age',
      'unattributed',
      'withdrawn',
      'account_mismatch',
    ])
    .nullable(),
  remainingPercent: percent.describe(
    'Current estimate. Null for a stale, unassigned or unavailable observation.'
  ),
  resetsAt: z.string().nullable(),
  status: z.enum(['fresh', 'stale', 'unavailable', 'unlimited']),
});

export const usageInput = z.object({ provider: provider.optional() });
export const usageOutput = z.object({
  partial: z.boolean(),
  profiles: z.array(
    z.object({
      partial: z.boolean(),
      profile: z
        .string()
        .describe(
          'Local client directory label. This does not identify a signed-in account.'
        ),
      provider,
      source: z.enum(['codex_rollout', 'claude_cache', 'claude_statusline']),
      windows: z.array(usageWindow),
    })
  ),
});

export type UsageWindow = z.infer<typeof usageWindow>;
export type UsageReport = z.infer<typeof usageOutput>;
export type UsageProfile = UsageReport['profiles'][number];
export type Provider = UsageProfile['provider'];
