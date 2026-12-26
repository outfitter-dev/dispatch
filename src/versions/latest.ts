import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { resolveDispatchStateDir, writePrivateJson } from '../cli/config.js';
import { latestVersionSources, managedClis } from './catalog.js';
import type { ManagedCli } from './catalog.js';
import type { CliEnv } from './probe.js';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FAILURE_RETRY_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;

const cacheEntrySchema = z.object({
  checkedAt: z.iso.datetime().nullable(),
  failedAt: z.iso.datetime().nullable(),
  version: z.string().nullable(),
});

const cacheSchema = z.object({
  entries: z.partialRecord(z.enum(managedClis), cacheEntrySchema),
  version: z.literal(1),
});

type CacheEntry = z.infer<typeof cacheEntrySchema>;
type CacheEntries = z.infer<typeof cacheSchema>['entries'];

export type LatestVersion = Readonly<{
  /** When the vendor last answered, or null when it never has. */
  checkedAt: string | null;
  version: string | null;
}>;

export type LatestVersions = Readonly<Record<ManagedCli, LatestVersion>>;

export type FetchLatest = (url: string, init: RequestInit) => Promise<Response>;

/** `cached` never uses the network; `refresh` ignores what is cached. */
export type LatestVersionPolicy = 'cached' | 'normal' | 'refresh';

/** Whether the operator turned off automatic version checks. */
export const updateChecksDisabled = (env: CliEnv): boolean => {
  const value = env.DISPATCH_NO_UPDATE_CHECK?.trim().toLowerCase();
  return value === '1' || value === 'true';
};

const cachePath = (env: CliEnv): string =>
  join(resolveDispatchStateDir({ ...env }), 'version-check.json');

const readCache = (env: CliEnv): CacheEntries => {
  try {
    const path = cachePath(env);
    if (lstatSync(path).isSymbolicLink()) {
      return {};
    }
    const parsed = cacheSchema.safeParse(
      JSON.parse(readFileSync(path, 'utf-8'))
    );
    return parsed.success ? parsed.data.entries : {};
  } catch {
    return {};
  }
};

const writeCache = (env: CliEnv, entries: CacheEntries): void => {
  try {
    writePrivateJson(cachePath(env), { entries, version: 1 });
  } catch {
    // The cache only saves requests; a read-only state directory is fine.
  }
};

const isWithin = (
  timestamp: string | null,
  windowMs: number,
  now: number
): boolean => {
  if (timestamp === null) {
    return false;
  }
  const age = now - Date.parse(timestamp);
  return age >= 0 && age < windowMs;
};

const needsFetch = (entry: CacheEntry | undefined, now: number): boolean =>
  entry === undefined ||
  !(
    isWithin(entry.checkedAt, CACHE_TTL_MS, now) ||
    isWithin(entry.failedAt, FAILURE_RETRY_MS, now)
  );

const fetchLatestVersion = async (
  cli: ManagedCli,
  fetchLatest: FetchLatest
): Promise<string | null> => {
  const source = latestVersionSources[cli];
  try {
    const response = await fetchLatest(source.url, {
      headers: {
        accept: 'application/json',
        'user-agent': 'dispatch-version-check',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return null;
    }
    const parsed = source.schema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const refreshedEntry = async (
  cli: ManagedCli,
  previous: CacheEntry | undefined,
  options: Readonly<{ fetchLatest: FetchLatest; now: Date }>
): Promise<CacheEntry> => {
  const version = await fetchLatestVersion(cli, options.fetchLatest);
  const at = options.now.toISOString();
  return version === null
    ? {
        checkedAt: previous?.checkedAt ?? null,
        failedAt: at,
        version: previous?.version ?? null,
      }
    : { checkedAt: at, failedAt: null, version };
};

/**
 * Returns the newest published versions, from the cache when it is recent.
 * An unreachable vendor leaves the last known answer in place.
 */
export const readLatestVersions = async (options: {
  env: CliEnv;
  fetchLatest?: FetchLatest;
  now?: () => Date;
  policy: LatestVersionPolicy;
}): Promise<LatestVersions> => {
  const { env, fetchLatest = fetch, policy } = options;
  const now = options.now?.() ?? new Date();
  const entries = { ...readCache(env) };
  const stale =
    policy === 'cached'
      ? []
      : managedClis.filter(
          (cli) =>
            policy === 'refresh' || needsFetch(entries[cli], now.getTime())
        );
  if (stale.length > 0) {
    await Promise.all(
      stale.map(async (cli) => {
        entries[cli] = await refreshedEntry(cli, entries[cli], {
          fetchLatest,
          now,
        });
      })
    );
    writeCache(env, entries);
  }
  const latest = (cli: ManagedCli): LatestVersion => ({
    checkedAt: entries[cli]?.checkedAt ?? null,
    version: entries[cli]?.version ?? null,
  });
  return {
    agy: latest('agy'),
    amber: latest('amber'),
    claude: latest('claude'),
    codex: latest('codex'),
    dispatch: latest('dispatch'),
    rex: latest('rex'),
  };
};
