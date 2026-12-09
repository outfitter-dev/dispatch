#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const RELEASE_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
] as const;

export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

interface TargetSpec {
  readonly cpu: 'arm64' | 'x64';
  readonly expectedOxcBinding: string;
  readonly os: 'darwin' | 'linux';
}

const TARGET_SPECS: Record<ReleaseTarget, TargetSpec> = {
  'darwin-arm64': {
    cpu: 'arm64',
    expectedOxcBinding: '@oxc-parser/binding-darwin-arm64',
    os: 'darwin',
  },
  'darwin-x64': {
    cpu: 'x64',
    expectedOxcBinding: '@oxc-parser/binding-darwin-x64',
    os: 'darwin',
  },
  'linux-arm64': {
    cpu: 'arm64',
    expectedOxcBinding: '@oxc-parser/binding-linux-arm64-gnu',
    os: 'linux',
  },
  'linux-x64': {
    cpu: 'x64',
    expectedOxcBinding: '@oxc-parser/binding-linux-x64-gnu',
    os: 'linux',
  },
};

export interface ReleaseArchiveResult {
  archives: readonly {
    filename: string;
    path: string;
    sha256: string;
    target: ReleaseTarget;
  }[];
  checksumsPath: string;
  revision: string;
  version: string;
}

const INCLUDED_PATHS = [
  'LICENSE',
  'README.md',
  'bin',
  'bun.lock',
  'package.json',
  'rex',
  'src',
  'trails.lock',
] as const;

export const isReleaseTarget = (value: string): value is ReleaseTarget =>
  (RELEASE_TARGETS as readonly string[]).includes(value);

export const currentHostTarget = (): ReleaseTarget | undefined => {
  const candidate = `${process.platform}-${process.arch}`;
  return isReleaseTarget(candidate) ? candidate : undefined;
};

const runOrThrow = (
  cmd: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
): string => {
  const result = Bun.spawnSync([...cmd], {
    cwd,
    env: env ?? { ...process.env },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Command failed (${result.exitCode}): ${cmd.join(' ')}\n${result.stderr.toString()}`
    );
  }
  return result.stdout.toString();
};

const sha256File = (filePath: string): string =>
  createHash('sha256').update(readFileSync(filePath)).digest('hex');

const resolveSourceRevision = (
  repoRoot: string,
  explicitRevision?: string
): string => {
  if (explicitRevision !== undefined && explicitRevision.trim() !== '') {
    return explicitRevision.trim();
  }
  return runOrThrow(['git', 'rev-parse', 'HEAD'], repoRoot).trim();
};

const createFakeGnuTimeout = (binDir: string): void => {
  const scriptPath = join(binDir, 'gtimeout');
  writeFileSync(
    scriptPath,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then',
      '  echo "timeout (GNU coreutils) 9.5"',
      '  exit 0',
      'fi',
      'shift',
      'exec "$@"',
      '',
    ].join('\n'),
    { encoding: 'utf-8', mode: 0o755 }
  );
  chmodSync(scriptPath, 0o755);
};

const verifyExtractedArchive = (
  archivePath: string,
  version: string,
  expectedRevision: string
): void => {
  const smokeDir = mkdtempSync(join(tmpdir(), 'dispatch-release-smoke-'));
  const extractDir = join(smokeDir, 'libexec');
  const binDir = join(smokeDir, 'bin');
  const homeDir = join(smokeDir, 'home');
  mkdirSync(extractDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  try {
    runOrThrow(['tar', '-xzf', archivePath, '-C', extractDir], smokeDir);
    const symlinkBin = join(binDir, 'dispatch');
    symlinkSync(join(extractDir, 'bin', 'dispatch'), symlinkBin);
    createFakeGnuTimeout(binDir);

    const smokeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      XDG_DATA_HOME: join(homeDir, '.local', 'share'),
      XDG_STATE_HOME: join(homeDir, '.local', 'state'),
    };

    const versionOut = runOrThrow(
      [symlinkBin, '--version'],
      smokeDir,
      smokeEnv
    ).trim();
    if (!versionOut.includes(version)) {
      throw new Error(
        `Extracted dispatch --version returned "${versionOut}", expected version "${version}"`
      );
    }

    const helpOut = runOrThrow([symlinkBin, '--help'], smokeDir, smokeEnv);
    if (!helpOut.includes('Usage: dispatch')) {
      throw new Error(
        'Extracted dispatch --help did not print Usage: dispatch'
      );
    }

    const hookSetupOut = runOrThrow(
      [symlinkBin, 'setup', 'codex'],
      smokeDir,
      smokeEnv
    );
    const hookSetupJson = JSON.parse(hookSetupOut) as {
      installDirectory?: string;
      providers?: readonly { provider: string }[];
    };
    if (
      typeof hookSetupJson.installDirectory !== 'string' ||
      !Array.isArray(hookSetupJson.providers) ||
      hookSetupJson.providers.length === 0
    ) {
      throw new Error(
        `Extracted dispatch setup codex returned unexpected payload: ${hookSetupOut}`
      );
    }
    const manifestPath = join(
      hookSetupJson.installDirectory,
      'install-manifest.json'
    );
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
      sourceRevision?: string;
    };
    if (manifest.sourceRevision !== expectedRevision) {
      throw new Error(
        `Hook manifest sourceRevision "${manifest.sourceRevision}" did not match expected release revision "${expectedRevision}"`
      );
    }
  } finally {
    rmSync(smokeDir, { force: true, recursive: true });
  }
};

export const buildReleaseArchives = (options: {
  outDir: string;
  repoRoot: string;
  revision?: string;
  targets?: readonly ReleaseTarget[];
  version?: string;
}): ReleaseArchiveResult => {
  const repoRoot = resolve(options.repoRoot);
  const pkg = JSON.parse(
    readFileSync(join(repoRoot, 'package.json'), 'utf-8')
  ) as { version: string };
  const version = options.version ?? pkg.version;
  const revision = resolveSourceRevision(repoRoot, options.revision);
  const targets = options.targets ?? RELEASE_TARGETS;
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });

  const hostTarget = currentHostTarget();
  const archives: {
    filename: string;
    path: string;
    sha256: string;
    target: ReleaseTarget;
  }[] = [];

  for (const target of targets) {
    const spec = TARGET_SPECS[target];
    const stageRoot = mkdtempSync(
      join(tmpdir(), `dispatch-release-stage-${target}-`)
    );
    const stageDir = join(stageRoot, `dispatch-v${version}-${target}`);
    mkdirSync(stageDir, { recursive: true });

    try {
      for (const relPath of INCLUDED_PATHS) {
        cpSync(join(repoRoot, relPath), join(stageDir, relPath), {
          recursive: true,
        });
      }

      writeFileSync(
        join(stageDir, 'release-metadata.json'),
        `${JSON.stringify({ revision, target, version }, null, 2)}\n`,
        'utf-8'
      );

      const wrapperPath = join(stageDir, 'bin', 'dispatch');
      writeFileSync(wrapperPath, "#!/usr/bin/env bun\nimport './cli.ts';\n", {
        encoding: 'utf-8',
        mode: 0o755,
      });
      chmodSync(wrapperPath, 0o755);
      chmodSync(join(stageDir, 'bin', 'cli.ts'), 0o755);

      runOrThrow(
        [
          process.execPath,
          'install',
          '--production',
          '--frozen-lockfile',
          '--ignore-scripts',
          `--os=${spec.os}`,
          `--cpu=${spec.cpu}`,
        ],
        stageDir
      );

      if (spec.os === 'linux') {
        for (const muslPkg of [
          'binding-linux-arm64-musl',
          'binding-linux-x64-musl',
        ]) {
          rmSync(join(stageDir, 'node_modules', '@oxc-parser', muslPkg), {
            force: true,
            recursive: true,
          });
        }
      }

      const bindingPath = join(
        stageDir,
        'node_modules',
        ...spec.expectedOxcBinding.split('/')
      );
      if (!existsSync(bindingPath)) {
        throw new Error(
          `Expected native binding ${spec.expectedOxcBinding} was not staged for target ${target}`
        );
      }

      const filename = `dispatch-v${version}-${target}.tar.gz`;
      const archivePath = join(outDir, filename);
      runOrThrow(['tar', '-czf', archivePath, '-C', stageDir, '.'], stageRoot);

      if (target === hostTarget) {
        verifyExtractedArchive(archivePath, version, revision);
      }

      archives.push({
        filename,
        path: archivePath,
        sha256: sha256File(archivePath),
        target,
      });
    } finally {
      rmSync(stageRoot, { force: true, recursive: true });
    }
  }

  const checksumsFilename = `dispatch-v${version}-SHA256SUMS`;
  const checksumsPath = join(outDir, checksumsFilename);
  const checksumLines = archives
    .map((entry) => `${entry.sha256}  ${entry.filename}`)
    .join('\n');
  writeFileSync(checksumsPath, `${checksumLines}\n`, 'utf-8');

  return { archives, checksumsPath, revision, version };
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  let outDir = resolve(dirname(import.meta.dir), 'dist', 'release');
  let version: string | undefined;
  let revision: string | undefined;
  const targets: ReleaseTarget[] = [];

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out-dir' && args[i + 1] !== undefined) {
      outDir = resolve(args[i + 1] ?? outDir);
      i += 1;
    } else if (args[i] === '--version' && args[i + 1] !== undefined) {
      version = args[i + 1];
      i += 1;
    } else if (args[i] === '--revision' && args[i + 1] !== undefined) {
      revision = args[i + 1];
      i += 1;
    } else if (args[i] === '--target' && args[i + 1] !== undefined) {
      const candidate = args[i + 1] ?? '';
      if (!isReleaseTarget(candidate)) {
        throw new Error(
          `Unsupported target "${candidate}". Expected one of: ${RELEASE_TARGETS.join(', ')}`
        );
      }
      targets.push(candidate);
      i += 1;
    }
  }

  const result = buildReleaseArchives({
    outDir,
    repoRoot: resolve(dirname(import.meta.dir)),
    revision,
    targets: targets.length > 0 ? targets : undefined,
    version,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
