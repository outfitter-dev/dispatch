import { realpathSync } from 'node:fs';

import * as Trails from '@ontrails/core';

import { probeInstalledCli } from './probe.js';
import type { CliEnv, InstalledCli } from './probe.js';
import type { UpdatableCli } from './update-plan.js';

const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
/** Time to clean up between the request to stop and the forced stop. */
const STOP_GRACE_MS = 5000;
const OUTPUT_GRACE_MS = 500;
const OUTPUT_TAIL_CHARS = 2000;

export type UpdateRun = Readonly<{
  /** Null when the updater could not start or was stopped at the deadline. */
  exitCode: number | null;
  /** The end of what the updater printed, for explaining a failure. */
  outputTail: string;
}>;

/** Runs a planned update command and reads the version it left behind. */
export type CliUpdater = Readonly<{
  /** Reads the installed copy again, from a new process. */
  inspect: (cli: UpdatableCli) => Promise<InstalledCli>;
  realPathOf: (path: string) => string | null;
  run: (command: readonly string[]) => Promise<UpdateRun>;
}>;

const realPathOf = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/** Keeps reading, so a chatty updater never blocks, and holds only the end. */
const collectTail = (stream: ReadableStream<Uint8Array<ArrayBuffer>>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = '';
  const finished = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          return;
        }
        tail = (tail + decoder.decode(value, { stream: true })).slice(
          -OUTPUT_TAIL_CHARS
        );
      }
    } catch {
      // A stream that breaks leaves what was already read.
    }
  })();
  return {
    /** A background child can hold the output open, so the wait is short. */
    end: async (): Promise<string> => {
      await Promise.race([finished, Bun.sleep(OUTPUT_GRACE_MS)]);
      await reader.cancel().catch(() => null);
      return tail;
    },
  };
};

export const runUpdateCommand = async (
  command: readonly string[],
  env: CliEnv,
  timeoutMs: number = UPDATE_TIMEOUT_MS,
  stopGraceMs: number = STOP_GRACE_MS
): Promise<UpdateRun> => {
  try {
    const child = Bun.spawn([...command], {
      env: { ...env },
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    });
    let timedOut = false;
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const stop = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceStop = setTimeout(() => child.kill('SIGKILL'), stopGraceMs);
    }, timeoutMs);
    const outputs = [collectTail(child.stdout), collectTail(child.stderr)];
    await child.exited;
    clearTimeout(stop);
    clearTimeout(forceStop);
    const tails = await Promise.all(outputs.map((output) => output.end()));
    return {
      exitCode: timedOut ? null : child.exitCode,
      outputTail: Bun.stripANSI(tails.join('\n')).trim(),
    };
  } catch (error) {
    return {
      exitCode: null,
      outputTail: error instanceof Error ? error.message : String(error),
    };
  }
};

/** This process keeps its old files loaded, so a new one reads the version. */
const inspectDispatch = async (env: CliEnv): Promise<InstalledCli> => {
  const running = await probeInstalledCli('dispatch', env);
  const path = Bun.which('dispatch', { PATH: env.PATH ?? '' });
  if (path === null) {
    return { ...running, version: null };
  }
  const { exitCode, outputTail } = await runUpdateCommand(
    [path, '--version'],
    env,
    10_000
  );
  const version = /^dispatch v?(\d+\.\d+\.\d+\S*)$/mu.exec(outputTail)?.[1];
  return {
    ...running,
    path,
    version: exitCode === 0 ? (version ?? null) : null,
  };
};

export const createCliUpdater = (env: CliEnv): CliUpdater => ({
  inspect: (cli) =>
    cli === 'dispatch' ? inspectDispatch(env) : probeInstalledCli(cli, env),
  realPathOf,
  run: (command) => runUpdateCommand(command, env),
});

export const cliUpdaterResource = Trails.resource<CliUpdater>('cli.updater', {
  create: (context) => Trails.Result.ok(createCliUpdater(context.env ?? {})),
  // The mock starts nothing, so tests never change the host.
  mock: () => ({
    inspect: (cli) =>
      Promise.resolve({ cli, path: null, provenance: null, version: null }),
    realPathOf: () => null,
    run: () => Promise.resolve({ exitCode: 0, outputTail: '' }),
  }),
});
