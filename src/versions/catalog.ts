import { z } from 'zod';

/** The CLIs whose versions Dispatch reports, in display order. */
export const managedClis = [
  'dispatch',
  'rex',
  'amber',
  'codex',
  'claude',
  'agy',
] as const;

export type ManagedCli = (typeof managedClis)[number];

/** CLIs that Dispatch finds on PATH and asks for a version. */
export type ProbedCli = Exclude<ManagedCli, 'dispatch'>;

const semver = String.raw`(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`;

export const versionProbes: Readonly<
  Record<ProbedCli, Readonly<{ args: readonly string[]; pattern: RegExp }>>
> = {
  agy: {
    args: ['--version'],
    pattern: new RegExp(
      String.raw`^(?:(?:agy|antigravity)(?: cli)?(?: version)? )?v?${semver}`,
      'imu'
    ),
  },
  // Unrelated tools are also called amber, such as the Crystal web framework.
  // Their output has other words before the version, so it does not match.
  amber: {
    args: ['--version'],
    pattern: new RegExp(
      String.raw`^(?:amber (?:version )?)?v?${semver}`,
      'imu'
    ),
  },
  claude: {
    args: ['--version'],
    pattern: new RegExp(String.raw`^${semver} \(Claude Code\)`, 'mu'),
  },
  codex: {
    args: ['--version'],
    pattern: new RegExp(String.raw`^codex(?:-cli)? v?${semver}`, 'mu'),
  },
  rex: {
    args: ['version'],
    pattern: new RegExp(String.raw`^rex v?${semver}`, 'mu'),
  },
};

export const parseCliVersion = (
  cli: ProbedCli,
  output: string
): string | null => versionProbes[cli].pattern.exec(output)?.[1] ?? null;

const plainVersion = z
  .string()
  .transform((value) => value.trim().replace(/^v/u, ''))
  .pipe(z.string().regex(new RegExp(`^${semver}$`, 'u')));

const versionDocument = z
  .object({ version: plainVersion })
  .transform((document) => document.version);

const githubRelease = z
  .object({ tag_name: plainVersion })
  .transform((release) => release.tag_name);

const antigravityPlatform = (): string => {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux';
  return `${os}_${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
};

/** Where each vendor publishes its current stable version. */
export const latestVersionSources: Readonly<
  Record<ManagedCli, Readonly<{ schema: z.ZodType<string>; url: string }>>
> = {
  agy: {
    schema: versionDocument,
    url: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${antigravityPlatform()}.json`,
  },
  amber: {
    schema: githubRelease,
    url: 'https://api.github.com/repos/rawnly/amber/releases/latest',
  },
  claude: {
    schema: versionDocument,
    url: 'https://registry.npmjs.org/@anthropic-ai/claude-code/latest',
  },
  codex: {
    schema: versionDocument,
    url: 'https://registry.npmjs.org/@openai/codex/latest',
  },
  dispatch: {
    schema: githubRelease,
    url: 'https://api.github.com/repos/outfitter-dev/dispatch/releases/latest',
  },
  rex: {
    schema: versionDocument,
    url: 'https://blob.superlogical.com/api/releases/rex/stable',
  },
};
