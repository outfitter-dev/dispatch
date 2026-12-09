#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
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

export interface ReleaseArchiveResult {
  archives: readonly {
    filename: string;
    path: string;
    sha256: string;
    target: ReleaseTarget;
  }[];
  checksumsPath: string;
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

const verifyStagedExecutable = (stageDir: string, version: string): void => {
  const smokeDir = mkdtempSync(join(tmpdir(), 'dispatch-release-smoke-'));
  try {
    const symlinkBin = join(smokeDir, 'dispatch');
    symlinkSync(join(stageDir, 'bin', 'dispatch'), symlinkBin);
    const versionOut = runOrThrow([symlinkBin, '--version'], smokeDir).trim();
    if (!versionOut.includes(version)) {
      throw new Error(
        `Staged dispatch --version returned "${versionOut}", expected version "${version}"`
      );
    }
    const helpOut = runOrThrow([symlinkBin, '--help'], smokeDir);
    if (!helpOut.includes('Usage: dispatch')) {
      throw new Error('Staged dispatch --help did not print Usage: dispatch');
    }
  } finally {
    rmSync(smokeDir, { force: true, recursive: true });
  }
};

export const buildReleaseArchives = (options: {
  outDir: string;
  repoRoot: string;
  targets?: readonly ReleaseTarget[];
  version?: string;
}): ReleaseArchiveResult => {
  const repoRoot = resolve(options.repoRoot);
  const pkg = JSON.parse(
    readFileSync(join(repoRoot, 'package.json'), 'utf-8')
  ) as { version: string };
  const version = options.version ?? pkg.version;
  const targets = options.targets ?? RELEASE_TARGETS;
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });

  const stageRoot = mkdtempSync(join(tmpdir(), 'dispatch-release-stage-'));
  const stageDir = join(stageRoot, `dispatch-v${version}`);
  mkdirSync(stageDir, { recursive: true });

  try {
    for (const relPath of INCLUDED_PATHS) {
      cpSync(join(repoRoot, relPath), join(stageDir, relPath), {
        recursive: true,
      });
    }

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
      ],
      stageDir
    );

    verifyStagedExecutable(stageDir, version);

    const archives: {
      filename: string;
      path: string;
      sha256: string;
      target: ReleaseTarget;
    }[] = [];

    for (const target of targets) {
      const filename = `dispatch-v${version}-${target}.tar.gz`;
      const archivePath = join(outDir, filename);
      runOrThrow(['tar', '-czf', archivePath, '-C', stageDir, '.'], stageRoot);
      archives.push({
        filename,
        path: archivePath,
        sha256: sha256File(archivePath),
        target,
      });
    }

    const checksumsFilename = `dispatch-v${version}-SHA256SUMS`;
    const checksumsPath = join(outDir, checksumsFilename);
    const checksumLines = archives
      .map((entry) => `${entry.sha256}  ${entry.filename}`)
      .join('\n');
    writeFileSync(checksumsPath, `${checksumLines}\n`, 'utf-8');

    return { archives, checksumsPath, version };
  } finally {
    rmSync(stageRoot, { force: true, recursive: true });
  }
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  let outDir = resolve(dirname(import.meta.dir), 'dist', 'release');
  let version: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out-dir' && args[i + 1] !== undefined) {
      outDir = resolve(args[i + 1] ?? outDir);
      i += 1;
    } else if (args[i] === '--version' && args[i + 1] !== undefined) {
      version = args[i + 1];
      i += 1;
    }
  }
  const result = buildReleaseArchives({
    outDir,
    repoRoot: resolve(dirname(import.meta.dir)),
    version,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
