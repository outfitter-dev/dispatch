import { managedClis } from './catalog.js';
import type { ManagedCli } from './catalog.js';
import type { LatestVersion, LatestVersions } from './latest.js';
import type { InstalledCli } from './probe.js';

export type CliVersionReport = Readonly<{
  cli: ManagedCli;
  installedVersion: string | null;
  latestCheckedAt: string | null;
  latestVersion: string | null;
  path: string | null;
  provenance: InstalledCli['provenance'];
  /** Null when either version is unknown. */
  updateAvailable: boolean | null;
}>;

/** Whether `version` is behind `reference`; null when either is unknown. */
export const isOlderVersion = (
  version: string | null,
  reference: string | null
): boolean | null => {
  if (version === null || reference === null) {
    return null;
  }
  try {
    return Bun.semver.order(version, reference) < 0;
  } catch {
    return null;
  }
};

const reportFor = (
  installed: InstalledCli,
  latest: LatestVersion
): CliVersionReport => ({
  cli: installed.cli,
  installedVersion: installed.version,
  latestCheckedAt: latest.checkedAt,
  latestVersion: latest.version,
  path: installed.path,
  provenance: installed.provenance,
  updateAvailable: isOlderVersion(installed.version, latest.version),
});

export const buildVersionReports = (
  installed: readonly InstalledCli[],
  latest: LatestVersions
): CliVersionReport[] =>
  managedClis.flatMap((cli) => {
    const found = installed.find((entry) => entry.cli === cli);
    return found === undefined ? [] : [reportFor(found, latest[cli])];
  });

/** One line naming every available update, or null when there is none. */
export const describeUpdates = (
  reports: readonly CliVersionReport[]
): string | null => {
  const updates = reports
    .filter((report) => report.updateAvailable === true)
    .map(
      (report) =>
        `${report.cli} ${report.installedVersion} → ${report.latestVersion}`
    );
  return updates.length === 0
    ? null
    : `Updates available: ${updates.join(', ')}. Run \`dispatch versions\` for details.`;
};
