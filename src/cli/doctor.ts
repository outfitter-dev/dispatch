import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { openIdentityStoreScope } from '../services/identity.js';
import { readDispatchConfig, resolveDispatchConfigPath } from './config.js';
import { getServerStatus } from './server.js';
import type { ServerStatus } from './server.js';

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
    return {
      detail: `Valid 0600 config at ${configPath} (host=${loaded.value.hostName ?? 'unset'}, token=${loaded.value.bearerToken ? 'configured' : 'unset'})`,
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

const checkHooksReadOnly = (home: string): DoctorCheck => {
  const codexHooks = join(home, '.codex', 'hooks.json');
  const claudeSettings = join(home, '.claude', 'settings.json');
  const found: string[] = [];
  for (const [label, filePath] of [
    ['codex', codexHooks],
    ['claude', claudeSettings],
  ] as const) {
    if (!existsSync(filePath)) {
      continue;
    }
    try {
      const content = readFileSync(filePath, 'utf-8');
      if (content.includes('dispatch') || content.includes('hook-capture')) {
        found.push(label);
      }
    } catch {
      // Ignore unreadable user file in read-only doctor check.
    }
  }
  if (found.length === 0) {
    return {
      detail:
        'No Dispatch hooks detected; run `dispatch setup codex` to install',
      name: 'hooks',
      status: 'warn',
    };
  }
  return {
    detail: `Dispatch hooks present for: ${found.join(', ')}`,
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
    checkConfigPermissions(env),
    checkHooksReadOnly(home),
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
