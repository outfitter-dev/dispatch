import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { z } from 'zod';

/** Where an Antigravity profile's language server listens, and its token. */
export type AntigravityEndpoint = Readonly<{
  baseUrl: string;
  csrfToken: string;
}>;

type EndpointEnv = Readonly<Record<string, string | undefined>>;

export type AntigravityEndpointOptions = Readonly<{
  env: EndpointEnv;
  /** Directory holding one app-data directory per profile. */
  dataRoot?: string | undefined;
  /** Whether a process id is alive; defaults to a signal-0 probe. */
  isAlive?: (pid: number) => boolean;
}>;

const HUB_FILE = /^hub_\d+\.json$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const hubSchema = z.object({
  csrfToken: z.string().min(1),
  httpPort: z.number().int().min(1).max(65_535),
  pid: z.number().int().positive(),
});

/** A profile is one directory name, never a path. */
export const isProfileName = (profile: string): boolean =>
  profile.length > 0 &&
  profile !== '.' &&
  profile !== '..' &&
  !profile.includes('/') &&
  !profile.includes('\\') &&
  !profile.includes('\0');

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
};

/** Accepts only an http URL on a loopback host, so the token stays local. */
const loopbackBaseUrl = (address: string): string | null => {
  const withScheme = /^[a-z]+:\/\//i.test(address)
    ? address
    : `http://${address}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
};

const fromEnvironment = (
  profile: string,
  env: EndpointEnv
): AntigravityEndpoint | null => {
  const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  // The variables describe one profile's server; never route another
  // profile's conversation to it.
  if (!address || !csrfToken || !appDataDir) {
    return null;
  }
  if (basename(appDataDir) !== profile) {
    return null;
  }
  const baseUrl = loopbackBaseUrl(address);
  return baseUrl === null ? null : { baseUrl, csrfToken };
};

const readHub = (path: string): z.infer<typeof hubSchema> | null => {
  try {
    const parsed = hubSchema.safeParse(JSON.parse(readFileSync(path, 'utf-8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const fromHubFiles = (
  profile: string,
  dataRoot: string,
  isAlive: (pid: number) => boolean
): AntigravityEndpoint | null => {
  const directory = join(dataRoot, profile, 'daemon');
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return null;
  }
  for (const name of names.toSorted()) {
    if (!HUB_FILE.test(name)) {
      continue;
    }
    const hub = readHub(join(directory, name));
    // The number in the file name is not reliably the pid (some builds use the
    // port), so trust only the pid recorded inside, and only while it is alive.
    if (hub === null || !isAlive(hub.pid)) {
      continue;
    }
    return {
      baseUrl: `http://127.0.0.1:${hub.httpPort}`,
      csrfToken: hub.csrfToken,
    };
  }
  return null;
};

/**
 * Finds the running language server for one Antigravity profile: the
 * environment Antigravity sets for its own children when it names this
 * profile, then a live hub daemon's discovery file. Returns null when
 * neither is available. Reads files only; never writes them.
 */
export const discoverAntigravityEndpoint = (
  profile: string,
  options: AntigravityEndpointOptions
): AntigravityEndpoint | null =>
  fromEnvironment(profile, options.env) ??
  fromHubFiles(
    profile,
    options.dataRoot ?? join(homedir(), '.gemini'),
    options.isAlive ?? processIsAlive
  );
