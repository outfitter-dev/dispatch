import { basename } from 'node:path';

import type { ManagedCli } from './catalog.js';
import type { InstalledCli } from './probe.js';
import type { CliVersionReport } from './report.js';

/** The CLIs `dispatch update` handles. Rex updates belong to its operator. */
export const updatableClis = [
  'dispatch',
  'amber',
  'codex',
  'claude',
  'agy',
] as const satisfies readonly ManagedCli[];

export type UpdatableCli = (typeof updatableClis)[number];

export const updateActions = ['none', 'manual', 'update'] as const;

export type UpdatePlan = Readonly<{
  /** `manual` means that Dispatch will not run it; `reason` says why. */
  action: (typeof updateActions)[number];
  cli: UpdatableCli;
  command: readonly string[] | null;
  installedVersion: string | null;
  latestVersion: string | null;
  provenance: InstalledCli['provenance'];
  reason: string;
}>;

const npmPackages: Partial<Record<UpdatableCli, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
};

/** Each vendor's own updater, for a copy its installer put in place. */
const selfUpdateArgs: Partial<Record<UpdatableCli, readonly string[]>> = {
  agy: ['update'],
  amber: ['self-update'],
  claude: ['update'],
  codex: ['update'],
};

/**
 * Updates the formula or cask that owns the executable. Reading its name from
 * the path keeps a release channel such as `claude-code@latest`, and the
 * matching `brew` is the one in the same prefix.
 */
const homebrewCommand = (realPath: string): readonly string[] | null => {
  const match = /^(.+)\/(Cellar|Caskroom)\/([^/]+)\//u.exec(realPath);
  const [, prefix, kind, name] = match ?? [];
  if (prefix === undefined || name === undefined) {
    return null;
  }
  return [
    `${prefix}/bin/brew`,
    'upgrade',
    kind === 'Caskroom' ? '--cask' : '--formula',
    name,
  ];
};

/** Reinstalls a global npm package under the prefix that already holds it. */
const npmCommand = (
  cli: UpdatableCli,
  realPath: string
): readonly string[] | null => {
  const name = npmPackages[cli];
  if (name === undefined) {
    return null;
  }
  const at = realPath.indexOf(`/lib/node_modules/${name}/`);
  return at <= 0
    ? null
    : [
        'npm',
        'install',
        '--global',
        '--prefix',
        realPath.slice(0, at),
        `${name}@latest`,
      ];
};

const bunCommand = (cli: UpdatableCli): readonly string[] | null => {
  const name = npmPackages[cli];
  return name === undefined
    ? null
    : ['bun', 'add', '--global', `${name}@latest`];
};

const selfUpdateCommand = (
  cli: UpdatableCli,
  path: string
): readonly string[] | null => {
  const args = selfUpdateArgs[cli];
  return args === undefined ? null : [path, ...args];
};

const manualReasons: Readonly<
  Record<NonNullable<InstalledCli['provenance']>, string>
> = {
  bun: 'Dispatch does not know which Bun package this is',
  homebrew: 'Dispatch cannot tell which Homebrew package this is',
  mise: 'mise manages this copy; update it with `mise upgrade`',
  npm: 'this copy is not in a global npm folder; update it where it was added',
  source: 'this copy runs from a source checkout; update the checkout',
  standalone: 'this copy has no updater of its own; install the new version',
  system: 'a system package manager owns this copy and may need `sudo`',
  unknown: 'Dispatch cannot tell how this copy was installed',
};

/** The command that updates one installed copy, matched to its installer. */
export const updateCommandFor = (
  cli: UpdatableCli,
  installed: Readonly<{
    path: string;
    provenance: NonNullable<InstalledCli['provenance']>;
    realPath: string;
  }>
): readonly string[] | null => {
  switch (installed.provenance) {
    case 'homebrew': {
      return homebrewCommand(installed.realPath);
    }
    // A Node.js that mise installed keeps its global packages under mise.
    case 'mise':
    case 'npm': {
      return npmCommand(cli, installed.realPath);
    }
    case 'bun': {
      return bunCommand(cli);
    }
    case 'standalone': {
      return selfUpdateCommand(cli, installed.path);
    }
    default: {
      return null;
    }
  }
};

export const planUpdate = (
  cli: UpdatableCli,
  report: CliVersionReport,
  realPathOf: (path: string) => string | null
): UpdatePlan => {
  const { installedVersion, latestVersion, path, provenance } = report;
  const plan = (
    action: UpdatePlan['action'],
    reason: string,
    command: readonly string[] | null = null
  ): UpdatePlan => ({
    action,
    cli,
    command,
    installedVersion,
    latestVersion,
    provenance,
    reason,
  });
  if (path === null || provenance === null) {
    return plan('none', `${cli} is not installed`);
  }
  // Another tool can share the name, so an unrecognized version is left alone.
  if (installedVersion === null) {
    return plan('manual', `\`${basename(path)}\` did not report its version`);
  }
  if (report.updateAvailable === false) {
    return plan('none', `${cli} is up to date`);
  }
  const realPath = realPathOf(path);
  const command =
    realPath === null
      ? null
      : updateCommandFor(cli, { path, provenance, realPath });
  if (command === null) {
    return plan('manual', manualReasons[provenance]);
  }
  return plan(
    'update',
    latestVersion === null
      ? 'the latest version is unknown, so the updater decides'
      : `${latestVersion} is available`,
    command
  );
};
