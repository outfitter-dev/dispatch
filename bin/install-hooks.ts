#!/usr/bin/env bun

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  HookInstallationError,
  installHookCapture,
} from '../src/hooks/installation.js';

const repositoryRoot = dirname(import.meta.dir);

const commandOutput = (command: readonly string[]): string => {
  const result = Bun.spawnSync([...command], {
    cwd: repositoryRoot,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(
      result.stderr.toString().trim() || `${command[0]} exited unsuccessfully`
    );
  }
  return result.stdout.toString().trim();
};

const resolveGnuTimeout = (): string => {
  for (const name of ['gtimeout', 'timeout']) {
    const path = Bun.which(name);
    if (path === null) {
      continue;
    }
    const result = Bun.spawnSync([path, '--version'], {
      stderr: 'pipe',
      stdout: 'pipe',
    });
    if (
      result.exitCode === 0 &&
      result.stdout.toString().includes('GNU coreutils')
    ) {
      return path;
    }
  }
  throw new Error('GNU coreutils gtimeout or timeout is required');
};

const readReleaseMetadataRevision = (): string | undefined => {
  const metadataPath = join(repositoryRoot, 'release-metadata.json');
  if (!existsSync(metadataPath)) {
    return undefined;
  }
  const parsed = JSON.parse(readFileSync(metadataPath, 'utf-8')) as {
    revision?: unknown;
  };
  return typeof parsed.revision === 'string' && parsed.revision.trim() !== ''
    ? parsed.revision.trim()
    : undefined;
};

const sourceRevision = (): string => {
  if (!existsSync(join(repositoryRoot, '.git'))) {
    const releaseRevision = readReleaseMetadataRevision();
    if (releaseRevision !== undefined) {
      return releaseRevision;
    }
  }
  const revision = commandOutput(['git', 'rev-parse', 'HEAD']);
  const status = commandOutput([
    'git',
    'status',
    '--porcelain=v1',
    '--untracked-files=normal',
  ]);
  return status === '' ? revision : `${revision}+dirty`;
};

const temporaryDirectory = mkdtempSync(
  join(tmpdir(), 'dispatch-hook-install-')
);

try {
  const bundlePath = join(temporaryDirectory, 'hook-capture.js');
  commandOutput([
    process.execPath,
    'build',
    join(repositoryRoot, 'bin/hook-capture.ts'),
    '--target=bun',
    '--outfile',
    bundlePath,
  ]);
  const result = installHookCapture({
    artifacts: {
      bundle: readFileSync(bundlePath),
      runtimeConfig: readFileSync(
        join(repositoryRoot, 'bin/hook-capture.bunfig.toml')
      ),
      wrapper: readFileSync(
        join(repositoryRoot, 'bin/hook-capture-wrapper.sh')
      ),
    },
    homeDirectory: homedir(),
    installedAt: new Date(),
    runtimePath: process.execPath,
    sourceRevision: sourceRevision(),
    timeoutPath: resolveGnuTimeout(),
  });
  if (result.isErr()) {
    throw result.error;
  }
  const { value: report } = result;
  process.stdout.write(
    `${JSON.stringify({
      backupDirectory: report.backupDirectory,
      installDirectory: report.installDirectory,
      providers: report.providers,
    })}\n`
  );
} catch (error) {
  const detail =
    error instanceof HookInstallationError &&
    error.completedProviders.length > 0
      ? `; completed providers: ${error.completedProviders.join(', ')}`
      : '';
  process.stderr.write(
    `Dispatch Next hook installation failed: ${error instanceof Error ? error.message : 'unknown error'}${detail}\n`
  );
  process.exitCode = 1;
} finally {
  rmSync(temporaryDirectory, { force: true, recursive: true });
}
