import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  findHookCaptureCommands,
  parseHookCommand,
} from '../hooks/installation-config.js';
import type { InstalledHookPaths } from '../hooks/installation-config.js';
import { openIdentityStoreScope } from '../services/identity.js';
import {
  readDispatchConfig,
  resolveDispatchConfigPath,
  resolveWorkspaceSettings,
} from './config.js';
import { getServerStatus } from './server.js';
import type { ServerStatus } from './server.js';
import { readUpdateNotice } from '../versions/inventory.js';
import { updateChecksDisabled } from '../versions/latest.js';

export type DoctorCheckStatus = 'fail' | 'pass' | 'warn';

export interface DoctorCheck {
  detail: string;
  name: string;
  status: DoctorCheckStatus;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  ok: boolean;
}

const probeCommandVersion = (
  binary: string,
  args: readonly string[] = ['--version']
): { output?: string; path: string | null } => {
  const path = Bun.which(binary);
  if (path === null) {
    return { path: null };
  }
  const result = Bun.spawnSync([path, ...args], {
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const text = (
    result.stdout.toString().trim() || result.stderr.toString().trim()
  )
    .split('\n')[0]
    ?.trim();
  return { output: text, path };
};

const checkBinaryOnPath = (): DoctorCheck => {
  const dispatchPath = Bun.which('dispatch');
  if (dispatchPath === null) {
    return {
      detail: 'No `dispatch` executable found on PATH',
      name: 'path.dispatch',
      status: 'warn',
    };
  }
  try {
    const content = readFileSync(dispatchPath, 'utf-8').slice(0, 256);
    if (content.includes('outfitter.dispatch.cli')) {
      return {
        detail: `Legacy Python dispatch found at ${dispatchPath}; run \`uv tool uninstall outfitter-dispatch\` after installing Homebrew dispatch`,
        name: 'path.dispatch',
        status: 'warn',
      };
    }
  } catch {
    // Compiled binary or unreadable shebang — acceptable.
  }
  return {
    detail: `Resolved at ${dispatchPath}`,
    name: 'path.dispatch',
    status: 'pass',
  };
};

const checkConfigPermissions = (env: NodeJS.ProcessEnv): DoctorCheck => {
  const configPath = resolveDispatchConfigPath(env);
  if (!existsSync(configPath)) {
    return {
      detail: `Not initialized yet (${configPath}); \`dispatch server start\` creates it automatically`,
      name: 'config',
      status: 'pass',
    };
  }
  try {
    const stat = lstatSync(configPath);
    if (stat.isSymbolicLink()) {
      return {
        detail: `Refused: ${configPath} is a symlink`,
        name: 'config',
        status: 'fail',
      };
    }
    const mode = statSync(configPath).mode % 0o1000;
    if (mode % 0o100 !== 0) {
      return {
        detail: `Permissions on ${configPath} are 0${mode.toString(8)} (expected 0600)`,
        name: 'config',
        status: 'warn',
      };
    }
    const loaded = readDispatchConfig(env);
    if (loaded.isErr()) {
      return {
        detail: loaded.error.message,
        name: 'config',
        status: 'fail',
      };
    }
    const workspace = resolveWorkspaceSettings(loaded.value);
    return {
      detail: `Valid 0600 config at ${configPath} (host=${loaded.value.hostName ?? 'unset'}, token=${loaded.value.bearerToken ? 'configured' : 'unset'}; workspace: session=${workspace.sessionLabel}, windowless=${String(workspace.windowless)}, tuiTab=${workspace.tuiTab})`,
      name: 'config',
      status: 'pass',
    };
  } catch (error) {
    return {
      detail: error instanceof Error ? error.message : String(error),
      name: 'config',
      status: 'fail',
    };
  }
};

const isUsableFile = (path: string, mode: number): boolean => {
  try {
    accessSync(path, mode);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// The installed command drops events silently when one of these is unusable.
const unusableHookFiles = (paths: InstalledHookPaths): string[] =>
  [
    { mode: constants.R_OK, path: paths.wrapperPath },
    { mode: constants.X_OK, path: paths.runtimePath },
    { mode: constants.R_OK, path: paths.bundlePath },
    {
      mode: constants.R_OK,
      path: join(dirname(paths.bundlePath), 'hook-capture.bunfig.toml'),
    },
    { mode: constants.X_OK, path: paths.timeoutPath },
  ]
    .filter(({ mode, path }) => !isUsableFile(path, mode))
    .map(({ path }) => path);

interface HookInspection {
  readonly found: string[];
  readonly unreadable: string[];
  readonly unusable: Set<string>;
}

const inspectProviderHooks = (
  label: string,
  filePath: string,
  inspection: HookInspection
): void => {
  if (!existsSync(filePath)) {
    return;
  }
  try {
    const commands = findHookCaptureCommands(readFileSync(filePath), filePath);
    if (commands.length > 0) {
      inspection.found.push(label);
    }
    for (const command of commands) {
      const paths = parseHookCommand(command);
      if (paths === null) {
        inspection.unreadable.push(
          `${filePath}: a hook-capture command is not in the installed form`
        );
        continue;
      }
      for (const path of unusableHookFiles(paths)) {
        inspection.unusable.add(path);
      }
    }
  } catch (error) {
    inspection.unreadable.push(
      error instanceof Error ? error.message : `${filePath}: unreadable`
    );
  }
};

export const checkInstalledHooks = (home: string): DoctorCheck => {
  const inspection: HookInspection = {
    found: [],
    unreadable: [],
    unusable: new Set(),
  };
  inspectProviderHooks('codex', join(home, '.codex/hooks.json'), inspection);
  inspectProviderHooks(
    'claude',
    join(home, '.claude/settings.json'),
    inspection
  );
  const { found, unreadable, unusable } = inspection;
  if (unusable.size > 0) {
    return {
      detail: `Dispatch hooks (${found.join(', ')}) cannot capture events because these files are missing or not usable: ${[...unusable].join(', ')}; run \`dispatch setup codex\` to reinstall`,
      name: 'hooks',
      status: 'fail',
    };
  }
  if (unreadable.length > 0) {
    return {
      detail: `Could not verify hooks: ${unreadable.join('; ')}`,
      name: 'hooks',
      status: 'warn',
    };
  }
  if (found.length === 0) {
    return {
      detail:
        'No Dispatch hooks detected; run `dispatch setup codex` to install. This check does not see the hooks of the Dispatch client plugin',
      name: 'hooks',
      status: 'warn',
    };
  }
  return {
    detail: `Dispatch hooks ready for: ${found.join(', ')}`,
    name: 'hooks',
    status: 'pass',
  };
};

const checkCliBinary = (
  binary: string,
  versionArgs: readonly string[] = ['--version']
): DoctorCheck => {
  const probed = probeCommandVersion(binary, versionArgs);
  return {
    detail:
      probed.path === null
        ? `${binary} CLI not found on PATH`
        : `${probed.output ?? 'installed'} (${probed.path})`,
    name: `cli.${binary}`,
    status: probed.path === null ? 'warn' : 'pass',
  };
};

/** Uses cached answers only, so doctor stays quick and works offline. */
const checkUpdates = async (env: NodeJS.ProcessEnv): Promise<DoctorCheck[]> => {
  if (updateChecksDisabled(env)) {
    return [];
  }
  const notice = await readUpdateNotice(env, 'cached');
  return [
    {
      detail:
        notice ??
        'No update known from the last check; `dispatch versions` checks again',
      name: 'cli.updates',
      status: notice === null ? 'pass' : 'warn',
    },
  ];
};

const checkDatabase = async (env: NodeJS.ProcessEnv): Promise<DoctorCheck> => {
  const cwd = process.cwd();
  const storeResult = await openIdentityStoreScope({ cwd, env });
  if (storeResult.isErr()) {
    return {
      detail: storeResult.error.message,
      name: 'database',
      status: 'fail',
    };
  }
  const store = storeResult.value.identity;
  try {
    const health = store.health();
    return {
      detail: health.isOk()
        ? 'Identity SQLite store healthy (migrations verified)'
        : health.error.message,
      name: 'database',
      status: health.isOk() ? 'pass' : 'fail',
    };
  } finally {
    await storeResult.value.drain();
  }
};

const describeServer = (server: ServerStatus): string => {
  if (server.state === 'unknown') {
    return `Recorded as running (pid=${server.pid}) but did not answer; run \`dispatch server status\` again`;
  }
  return server.state === 'running'
    ? `Running (pid=${server.pid}, host=${server.hostName ?? 'unknown'}, mcp=${server.mcpUrl ?? 'none'}, healthy=${server.healthy})`
    : 'Not running (start with `dispatch server start`)';
};

export const runDoctorChecks = async (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): Promise<DoctorReport> => {
  const server = await getServerStatus(env);
  const checks: DoctorCheck[] = [
    {
      detail: `Bun ${Bun.version} (${process.execPath})`,
      name: 'runtime.bun',
      status: 'pass',
    },
    checkBinaryOnPath(),
    checkCliBinary('rex', ['version']),
    checkCliBinary('codex'),
    checkCliBinary('claude'),
    ...(await checkUpdates(env)),
    checkConfigPermissions(env),
    checkInstalledHooks(home),
    await checkDatabase(env),
    {
      detail: describeServer(server),
      name: 'server',
      status: server.state === 'unknown' ? 'warn' : 'pass',
    },
  ];

  return {
    checks,
    ok: checks.every((check) => check.status !== 'fail'),
  };
};

export const runDoctorCommand = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<number> => {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(
      'Usage: dispatch doctor [--json]\n\nCheck local Dispatch runtime, CLIs, hooks, config permissions, database, and server health.\n'
    );
    return 0;
  }
  const report = await runDoctorChecks(env);
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const icons: Record<DoctorCheckStatus, string> = {
      fail: 'FAIL',
      pass: 'OK  ',
      warn: 'WARN',
    };
    for (const check of report.checks) {
      process.stdout.write(
        `[${icons[check.status]}] ${check.name}: ${check.detail}\n`
      );
    }
  }
  return report.ok ? 0 : 1;
};
