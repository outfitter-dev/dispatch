import * as Trails from '@ontrails/core';

import { managedClis } from './catalog.js';
import type { ManagedCli } from './catalog.js';
import { readLatestVersions, updateChecksDisabled } from './latest.js';
import type { LatestVersionPolicy } from './latest.js';
import { probeInstalledCli } from './probe.js';
import type { CliEnv, InstalledCli } from './probe.js';
import { buildVersionReports, describeUpdates } from './report.js';
import type { CliVersionReport } from './report.js';

/** Reads the CLIs installed on this host and their published versions. */
export type CliVersions = Readonly<{
  installed: (cli: ManagedCli) => Promise<InstalledCli>;
  /** An explicit refresh asks the vendors even when checks are turned off. */
  report: (
    options: Readonly<{ refresh: boolean }>
  ) => Promise<CliVersionReport[]>;
}>;

const reportVersions = async (
  env: CliEnv,
  policy: LatestVersionPolicy
): Promise<CliVersionReport[]> => {
  const [installed, latest] = await Promise.all([
    Promise.all(managedClis.map((cli) => probeInstalledCli(cli, env))),
    readLatestVersions({ env, policy }),
  ]);
  return buildVersionReports(installed, latest);
};

export const createCliVersions = (env: CliEnv): CliVersions => ({
  installed: (cli) => probeInstalledCli(cli, env),
  report: ({ refresh }) => {
    const automatic = updateChecksDisabled(env) ? 'cached' : 'normal';
    return reportVersions(env, refresh ? 'refresh' : automatic);
  },
});

/**
 * Describes available updates for a startup notice, or null when there are
 * none or the operator turned checks off. It never rejects.
 */
export const readUpdateNotice = async (
  env: CliEnv,
  policy: Exclude<LatestVersionPolicy, 'refresh'> = 'normal'
): Promise<string | null> => {
  if (updateChecksDisabled(env)) {
    return null;
  }
  try {
    return describeUpdates(await reportVersions(env, policy));
  } catch {
    return null;
  }
};

const notInstalled = (cli: ManagedCli): InstalledCli => ({
  cli,
  path: null,
  provenance: null,
  version: null,
});

export const cliVersionsResource = Trails.resource<CliVersions>(
  'cli.versions',
  {
    create: (context) => Trails.Result.ok(createCliVersions(context.env ?? {})),
    // Tests run offline: the mock spawns no process and makes no request.
    mock: () => ({
      installed: (cli) => Promise.resolve(notInstalled(cli)),
      report: () => Promise.resolve([]),
    }),
  }
);
