import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { Result } from '@ontrails/core';

import { mergeHookSettings, parseSettings } from './installation-config.js';
import type { HookProvider } from './installation-config.js';

type InstallArtifacts = Readonly<{
  bundle: Uint8Array;
  wrapper: Uint8Array;
}>;

interface ProviderPreparation {
  addedEvents: string[];
  command: string;
  existed: boolean;
  original: Uint8Array | null;
  path: string;
  provider: HookProvider;
  updated: Uint8Array;
}

export type HookInstallationReport = Readonly<{
  backupDirectory: string;
  installDirectory: string;
  providers: readonly HookProvider[];
}>;

export class HookInstallationError extends Error {
  readonly completedProviders: readonly HookProvider[];

  constructor(
    message: string,
    completedProviders: readonly HookProvider[] = []
  ) {
    super(message);
    this.name = 'HookInstallationError';
    this.completedProviders = [...completedProviders];
  }
}

type InstallInput = Readonly<{
  artifacts: InstallArtifacts;
  beforeConfigWrite?: (provider: HookProvider) => void;
  beforeManifestWrite?: () => void;
  homeDirectory: string;
  installedAt: Date;
  runtimePath: string;
  sourceRevision: string;
  timeoutPath: string;
}>;

const readOptional = (path: string): Uint8Array | null =>
  existsSync(path) ? readFileSync(path) : null;

const bytesEqual = (
  left: Uint8Array | null,
  right: Uint8Array | null
): boolean => {
  if (left === null || right === null) {
    return left === right;
  }
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
};

const hash = (value: Uint8Array | null): string | null =>
  value === null ? null : createHash('sha256').update(value).digest('hex');

const isMissingPath = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

// POSIX rename replaces a symlink at the destination. Follow the chain and
// replace the final file so dotfile links keep pointing at the updated target.
const followSymlinks = (path: string): string => {
  const seen = new Set<string>();
  let current = path;
  for (let depth = 0; depth < 40; depth += 1) {
    if (seen.has(current)) {
      throw new Error(`refusing to follow a symlink chain: ${path}`);
    }
    seen.add(current);
    try {
      if (!lstatSync(current).isSymbolicLink()) {
        return current;
      }
    } catch (error) {
      if (isMissingPath(error)) {
        return current;
      }
      throw error;
    }
    const linkTarget = readlinkSync(current);
    current = isAbsolute(linkTarget)
      ? linkTarget
      : join(dirname(current), linkTarget);
  }
  throw new Error(`refusing to follow a symlink chain: ${path}`);
};

const writeAtomic = (path: string, value: Uint8Array, mode: number): void => {
  const temporary = join(dirname(path), `.dispatch-hooks-${randomUUID()}`);
  try {
    writeFileSync(temporary, value, { flag: 'wx', mode });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
};

const timestamp = (date: Date): string =>
  date
    .toISOString()
    .replaceAll('-', '')
    .replaceAll(':', '')
    .replace('.000', '');

const validateExecutable = (path: string, name: string): void => {
  if (!isAbsolute(path)) {
    throw new HookInstallationError(`${name} path must be absolute`);
  }
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw new HookInstallationError(`${name} is not executable: ${path}`);
  }
};

const prepareProvider = (input: {
  bundlePath: string;
  configPath: string;
  provider: HookProvider;
  runtimePath: string;
  timeoutPath: string;
  wrapperPath: string;
}): ProviderPreparation => {
  const original = readOptional(input.configPath);
  const settings = parseSettings(original, input.configPath);
  const merged = mergeHookSettings({
    bundlePath: input.bundlePath,
    provider: input.provider,
    runtimePath: input.runtimePath,
    settings,
    timeoutPath: input.timeoutPath,
    wrapperPath: input.wrapperPath,
  });
  return {
    ...merged,
    existed: original !== null,
    original,
    path: input.configPath,
    provider: input.provider,
    updated: new TextEncoder().encode(`${JSON.stringify(settings, null, 2)}\n`),
  };
};

const installHookCaptureOrThrow = (
  input: InstallInput
): HookInstallationReport => {
  validateExecutable(input.runtimePath, 'Bun runtime');
  validateExecutable(input.timeoutPath, 'timeout helper');

  const installDirectory = join(
    input.homeDirectory,
    '.local/share/dispatch-next/hooks'
  );
  const wrapperPath = join(installDirectory, 'hook-capture-wrapper.sh');
  const bundlePath = join(installDirectory, 'hook-capture.js');
  const manifestPath = join(installDirectory, 'install-manifest.json');
  let preparations: ProviderPreparation[];
  try {
    preparations = [
      prepareProvider({
        bundlePath,
        configPath: join(input.homeDirectory, '.claude/settings.json'),
        provider: 'claude',
        runtimePath: input.runtimePath,
        timeoutPath: input.timeoutPath,
        wrapperPath,
      }),
      prepareProvider({
        bundlePath,
        configPath: join(input.homeDirectory, '.codex/hooks.json'),
        provider: 'codex',
        runtimePath: input.runtimePath,
        timeoutPath: input.timeoutPath,
        wrapperPath,
      }),
    ];
  } catch (error) {
    throw new HookInstallationError(
      `hook configuration validation failed: ${error instanceof Error ? error.message : 'unknown error'}`
    );
  }

  const backupDirectory = join(
    installDirectory,
    'backups',
    timestamp(input.installedAt)
  );
  if (existsSync(backupDirectory)) {
    throw new HookInstallationError(
      `backup already exists for installation timestamp: ${backupDirectory}`
    );
  }

  try {
    mkdirSync(backupDirectory, { mode: 0o700, recursive: true });
    chmodSync(installDirectory, 0o700);
    chmodSync(join(installDirectory, 'backups'), 0o700);
    chmodSync(backupDirectory, 0o700);
    for (const preparation of preparations) {
      if (preparation.original !== null) {
        const backupPath = join(
          backupDirectory,
          `${preparation.provider}.json`
        );
        writeFileSync(backupPath, preparation.original, { mode: 0o600 });
        chmodSync(backupPath, 0o600);
      }
    }
    const previousManifest = readOptional(manifestPath);
    if (previousManifest !== null) {
      writeAtomic(
        join(backupDirectory, 'install-manifest.previous.json'),
        previousManifest,
        0o600
      );
      unlinkSync(manifestPath);
    }
    writeAtomic(bundlePath, input.artifacts.bundle, 0o600);
    writeAtomic(wrapperPath, input.artifacts.wrapper, 0o700);
  } catch (error) {
    throw new HookInstallationError(
      `failed to deploy hook artifacts: ${error instanceof Error ? error.message : 'unknown error'}`
    );
  }

  const completedProviders: HookProvider[] = [];
  for (const preparation of preparations) {
    try {
      input.beforeConfigWrite?.(preparation.provider);
      const current = readOptional(preparation.path);
      if (!bytesEqual(current, preparation.original)) {
        throw new Error('configuration changed during installation');
      }
      mkdirSync(dirname(preparation.path), { mode: 0o700, recursive: true });
      writeAtomic(followSymlinks(preparation.path), preparation.updated, 0o600);
      completedProviders.push(preparation.provider);
    } catch (error) {
      throw new HookInstallationError(
        `${preparation.provider} hook configuration was not written: ${error instanceof Error ? error.message : 'unknown error'}`,
        completedProviders
      );
    }
  }

  const manifest = {
    artifacts: {
      bundleSha256: hash(input.artifacts.bundle),
      wrapperSha256: hash(input.artifacts.wrapper),
    },
    configs: Object.fromEntries(
      preparations.map((preparation) => [
        preparation.provider,
        {
          addedEvents: preparation.addedEvents,
          afterSha256: hash(preparation.updated),
          backup: preparation.existed
            ? join(backupDirectory, `${preparation.provider}.json`)
            : null,
          beforeSha256: hash(preparation.original),
          command: preparation.command,
          path: preparation.path,
        },
      ])
    ),
    installedAt: input.installedAt.toISOString(),
    sourceRevision: input.sourceRevision,
  };
  try {
    input.beforeManifestWrite?.();
    for (const preparation of preparations) {
      if (!bytesEqual(readOptional(preparation.path), preparation.updated)) {
        throw new HookInstallationError(
          `${preparation.provider} hook configuration changed after installation`,
          completedProviders
        );
      }
    }
    writeAtomic(
      manifestPath,
      new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
      0o600
    );
  } catch (error) {
    if (error instanceof HookInstallationError) {
      throw error;
    }
    throw new HookInstallationError(
      `installation manifest was not written: ${error instanceof Error ? error.message : 'unknown error'}`,
      completedProviders
    );
  }
  return {
    backupDirectory,
    installDirectory,
    providers: completedProviders,
  };
};

export const installHookCapture = (
  input: InstallInput
): Result<HookInstallationReport, HookInstallationError> => {
  try {
    return Result.ok(installHookCaptureOrThrow(input));
  } catch (error) {
    return Result.err(
      error instanceof HookInstallationError
        ? error
        : new HookInstallationError(
            `hook installation failed: ${error instanceof Error ? error.message : 'unknown error'}`
          )
    );
  }
};
