import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readDispatchVersion } from '../cli/help.js';
import { parseCliVersion, versionProbes } from './catalog.js';
import type { ManagedCli, ProbedCli } from './catalog.js';

export type CliEnv = Readonly<Record<string, string | undefined>>;

export const cliProvenances = [
  'bun',
  'homebrew',
  'mise',
  'npm',
  'source',
  'standalone',
  'system',
  'unknown',
] as const;

export type CliProvenance = (typeof cliProvenances)[number];

export type InstalledCli = Readonly<{
  cli: ManagedCli;
  /** Resolved executable, or null when the CLI is not installed. */
  path: string | null;
  provenance: CliProvenance | null;
  /** Null when the CLI is missing or its output was not recognized. */
  version: string | null;
}>;

const PROBE_TIMEOUT_MS = 5000;
const LAUNCH_PROBE_TIMEOUT_MS = 3000;
const MAX_OUTPUT_BYTES = 16_384;

/** Infers how a CLI was installed from where its executable really lives. */
export const cliProvenanceOf = (
  realPath: string,
  home: string = homedir()
): CliProvenance => {
  if (/\/(?:Cellar|Caskroom)\//u.test(realPath)) {
    return 'homebrew';
  }
  if (realPath.includes('/mise/installs/')) {
    return 'mise';
  }
  if (realPath.includes('/.bun/install/global/')) {
    return 'bun';
  }
  if (realPath.includes('/node_modules/')) {
    return 'npm';
  }
  if (/^\/(?:usr\/)?s?bin\//u.test(realPath)) {
    return 'system';
  }
  return realPath.startsWith(`${home}/`) ||
    realPath.startsWith('/usr/local/') ||
    realPath.startsWith('/opt/')
    ? 'standalone'
    : 'unknown';
};

/**
 * Finds the copy that Dispatch launches. `DISPATCH_CODEX_PATH` is left out
 * because it selects the Codex that delivers messages, not the one launched.
 */
const executableFor = (cli: ProbedCli, env: CliEnv): string | null => {
  const configured = cli === 'agy' ? env.DISPATCH_AGY_PATH : undefined;
  return Bun.which(configured || cli, { PATH: env.PATH ?? '' });
};

const provenanceFor = (path: string): CliProvenance => {
  try {
    return cliProvenanceOf(realpathSync(path));
  } catch {
    return 'unknown';
  }
};

/**
 * Reads what a process prints until it closes its output or the deadline
 * passes. A wrapper's own children can hold the output open after the wrapper
 * has been stopped, so waiting for the end alone could wait forever.
 */
const readUntil = async (
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  timeoutMs: number
): Promise<string> => {
  const reader = stream.getReader();
  const deadline = setTimeout(() => void reader.cancel(), timeoutMs);
  const decoder = new TextDecoder();
  let output = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return output + decoder.decode();
      }
      output += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(deadline);
  }
};

const probeVersion = async (
  cli: ProbedCli,
  path: string,
  env: CliEnv,
  timeoutMs: number
): Promise<string | null> => {
  try {
    const child = Bun.spawn([path, ...versionProbes[cli].args], {
      env: { ...env },
      killSignal: 'SIGKILL',
      maxBuffer: MAX_OUTPUT_BYTES,
      stderr: 'ignore',
      stdin: 'ignore',
      stdout: 'pipe',
      timeout: timeoutMs,
    });
    const output = await readUntil(child.stdout, timeoutMs);
    await child.exited;
    return child.exitCode === 0 ? parseCliVersion(cli, output) : null;
  } catch {
    return null;
  }
};

/** The copy of Dispatch that is running, which needs no process to inspect. */
const runningDispatch = (): InstalledCli => {
  const root = join(import.meta.dir, '..', '..');
  const path = join(root, 'bin', 'cli.ts');
  return {
    cli: 'dispatch',
    path,
    provenance: existsSync(join(root, '.git')) ? 'source' : provenanceFor(path),
    version: readDispatchVersion(),
  };
};

/** Reads one installed CLI. Failures are reported as an unknown version. */
export const probeInstalledCli = async (
  cli: ManagedCli,
  env: CliEnv,
  timeoutMs: number = PROBE_TIMEOUT_MS
): Promise<InstalledCli> => {
  if (cli === 'dispatch') {
    return runningDispatch();
  }
  const path = executableFor(cli, env);
  return path === null
    ? { cli, path: null, provenance: null, version: null }
    : {
        cli,
        path,
        provenance: provenanceFor(path),
        version: await probeVersion(cli, path, env, timeoutMs),
      };
};

/**
 * Reads the version of an executable that is about to be launched. A launch
 * goes ahead without one, so every failure is null.
 */
export const readCliVersionSync = (
  cli: ProbedCli,
  executable: string
): string | null => {
  try {
    const result = Bun.spawnSync([executable, ...versionProbes[cli].args], {
      killSignal: 'SIGKILL',
      maxBuffer: MAX_OUTPUT_BYTES,
      stderr: 'ignore',
      stdin: 'ignore',
      stdout: 'pipe',
      timeout: LAUNCH_PROBE_TIMEOUT_MS,
    });
    return result.success
      ? parseCliVersion(cli, result.stdout.toString())
      : null;
  } catch {
    return null;
  }
};
