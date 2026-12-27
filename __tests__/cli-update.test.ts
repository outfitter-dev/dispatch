import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError, createTrailContext, run } from '@ontrails/core';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { app } from '../src/app.js';
import { localOperatorPermit } from '../src/permits.js';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type { CliVersions } from '../src/versions/inventory.js';
import { cliVersionsResource } from '../src/versions/inventory.js';
import type { CliVersionReport } from '../src/versions/report.js';
import { planUpdate, updateCommandFor } from '../src/versions/update-plan.js';
import {
  cliUpdaterResource,
  createCliUpdater,
  runUpdateCommand,
} from '../src/versions/updater.js';
import type { CliUpdater, UpdateRun } from '../src/versions/updater.js';

const tempDirs: string[] = [];

const makeBin = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-update-'));
  tempDirs.push(dir);
  return dir;
};

const script = (dir: string, name: string, body: string): string => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

const reportOf = (
  changes: Partial<CliVersionReport> = {}
): CliVersionReport => ({
  cli: 'codex',
  installedVersion: '1.0.0',
  latestCheckedAt: '2026-12-01T00:00:00.000Z',
  latestVersion: '1.1.0',
  path: '/home/me/.local/bin/codex',
  provenance: 'standalone',
  updateAvailable: true,
  ...changes,
});

const same = (path: string): string => path;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe('update commands follow the installer (DIS-173)', () => {
  test('Homebrew updates the package that owns the file, on its own channel', () => {
    const brew = (realPath: string) =>
      updateCommandFor('claude', {
        path: '/opt/homebrew/bin/claude',
        provenance: 'homebrew',
        realPath,
      });
    expect(
      brew('/opt/homebrew/Caskroom/claude-code@latest/2.1.0/claude')
    ).toEqual([
      '/opt/homebrew/bin/brew',
      'upgrade',
      '--cask',
      'claude-code@latest',
    ]);
    expect(
      brew('/home/linuxbrew/.linuxbrew/Cellar/amber-rex/0.2.5/bin/amber')
    ).toEqual([
      '/home/linuxbrew/.linuxbrew/bin/brew',
      'upgrade',
      '--formula',
      'amber-rex',
    ]);
  });

  test('npm updates the same global folder, also under mise', () => {
    const npm = (provenance: 'mise' | 'npm', realPath: string) =>
      updateCommandFor('codex', { path: realPath, provenance, realPath });
    expect(
      npm(
        'mise',
        '/home/me/.local/share/mise/installs/node/24.1.0/lib/node_modules/@openai/codex/bin/codex.js'
      )
    ).toEqual([
      'npm',
      'install',
      '--global',
      '--prefix',
      '/home/me/.local/share/mise/installs/node/24.1.0',
      '@openai/codex@latest',
    ]);
    // A copy in a project, and a tool that mise installed itself.
    expect(
      npm('npm', '/home/me/app/node_modules/@openai/codex/bin/codex.js')
    ).toBeNull();
    expect(
      npm('mise', '/home/me/.local/share/mise/installs/codex/1.0.0/codex')
    ).toBeNull();
  });

  test('Bun updates the global package of a CLI it is known to ship', () => {
    const bun = (cli: 'claude' | 'dispatch') =>
      updateCommandFor(cli, {
        path: `/home/me/.bun/bin/${cli}`,
        provenance: 'bun',
        realPath: `/home/me/.bun/install/global/node_modules/${cli}/cli.js`,
      });
    expect(bun('claude')).toEqual([
      'bun',
      'add',
      '--global',
      '@anthropic-ai/claude-code@latest',
    ]);
    expect(bun('dispatch')).toBeNull();
  });

  test('an installed copy with its own updater runs that updater', () => {
    const own = (cli: 'agy' | 'amber' | 'claude' | 'codex' | 'dispatch') =>
      updateCommandFor(cli, {
        path: `/bin-of/${cli}`,
        provenance: 'standalone',
        realPath: `/bin-of/${cli}`,
      });
    expect(own('agy')).toEqual(['/bin-of/agy', 'update']);
    expect(own('amber')).toEqual(['/bin-of/amber', 'self-update']);
    expect(own('claude')).toEqual(['/bin-of/claude', 'update']);
    expect(own('codex')).toEqual(['/bin-of/codex', 'update']);
    expect(own('dispatch')).toBeNull();
  });

  test('leaves alone what is missing, current, unrecognized or not ours', () => {
    const action = (changes: Partial<CliVersionReport>) => {
      const plan = planUpdate('codex', reportOf(changes), same);
      return [plan.action, plan.command === null];
    };
    expect(action({ path: null, provenance: null })).toEqual(['none', true]);
    expect(action({ updateAvailable: false })).toEqual(['none', true]);
    expect(action({ installedVersion: null, updateAvailable: null })).toEqual([
      'manual',
      true,
    ]);
    for (const provenance of ['source', 'system', 'unknown'] as const) {
      expect(action({ provenance })).toEqual(['manual', true]);
    }
    expect(action({ latestVersion: null, updateAvailable: null })).toEqual([
      'update',
      false,
    ]);
  });
});

describe('running an updater (DIS-173)', () => {
  test('gives it no input and keeps the end of a long output', async () => {
    const dir = makeBin();
    const path = script(
      dir,
      'updater',
      'cat; i=0; while [ $i -lt 5000 ]; do echo "line $i"; i=$((i+1)); done; echo broken >&2; exit 3'
    );
    const { exitCode, outputTail } = await runUpdateCommand([path], {
      PATH: '/usr/bin:/bin',
    });
    expect(exitCode).toBe(3);
    expect(outputTail).toContain('line 4999');
    expect(outputTail).not.toContain('line 10\n');
    expect(outputTail).toEndWith('broken');
  });

  test('stops at the deadline and reports a missing command', async () => {
    const path = script(makeBin(), 'updater', 'exec sleep 30');
    const env = { PATH: '/usr/bin:/bin' };
    const late = await runUpdateCommand([path], env, 100);
    expect(late.exitCode).toBeNull();
    const missing = await runUpdateCommand(['/nowhere/updater'], env);
    expect(missing.exitCode).toBeNull();
  });

  test('ends an updater that ignores the request to stop', async () => {
    const path = script(
      makeBin(),
      'updater',
      "trap '' TERM; i=0; while [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done"
    );
    const started = Date.now();
    const stuck = await runUpdateCommand(
      [path],
      { PATH: '/usr/bin:/bin' },
      100,
      100
    );
    expect(stuck.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('reads the new Dispatch version from a new process', async () => {
    const dir = makeBin();
    script(dir, 'dispatch', 'echo "dispatch 99.1.2"');
    const inspected = await createCliUpdater({ PATH: dir }).inspect('dispatch');
    expect(inspected.version).toBe('99.1.2');
    const absent = await createCliUpdater({ PATH: '' }).inspect('dispatch');
    expect(absent.version).toBeNull();
  });
});

const runUpdate = async (
  input: Readonly<{ confirm?: boolean; target?: string }>,
  options: Readonly<{
    dryRun?: boolean;
    reports?: readonly CliVersionReport[];
    result?: (command: string) => UpdateRun;
    verified?: string | null;
  }> = {}
) => {
  const commands: string[] = [];
  const refreshes: boolean[] = [];
  const versions: CliVersions = {
    installed: () => Promise.reject(new Error('not used')),
    report: ({ refresh }) => {
      refreshes.push(refresh);
      return Promise.resolve([...(options.reports ?? [reportOf()])]);
    },
  };
  const updater: CliUpdater = {
    inspect: (cli) =>
      Promise.resolve({
        cli,
        path: `/bin/${cli}`,
        provenance: 'standalone',
        version: options.verified === undefined ? '1.1.0' : options.verified,
      }),
    realPathOf: same,
    run: (command) => {
      const line = command.join(' ');
      commands.push(line);
      return Promise.resolve(
        options.result?.(line) ?? { exitCode: 0, outputTail: '' }
      );
    },
  };
  const identity = openIdentityStore(':memory:').unwrap();
  try {
    const host = identity.ensureHost({ name: 'local' }).unwrap();
    const agent = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad650',
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
    authorizeAgent(identity, {
      ...agent,
      confirm: true,
      expectedGeneration: 0,
      launchedCliVersion: '1.0.0',
      operatorReference: 'test:0',
      processPid: 41,
    }).unwrap();
    const result = await run(app, 'system.update', input, {
      ctx: createTrailContext({
        dryRun: options.dryRun,
        env: {},
        permit: localOperatorPermit('test'),
      }),
      resources: {
        [cliUpdaterResource.id]: updater,
        [cliVersionsResource.id]: versions,
        [identityStoreResource.id]: identity,
      },
    });
    return {
      agentId: agent.canonicalConversationId,
      commands,
      refreshes,
      result,
    };
  } finally {
    identity.close();
  }
};

const update = '/home/me/.local/bin/codex update';

describe('dispatch update (DIS-173)', () => {
  test('previews by default, and --dry-run wins over --confirm', async () => {
    for (const [input, dryRun] of [
      [{}, false],
      [{ confirm: true }, true],
    ] as const) {
      const { commands, refreshes, result } = await runUpdate(input, {
        dryRun,
      });
      expect(commands).toEqual([]);
      expect(refreshes).toEqual([false]);
      expect(result.unwrap()).toMatchObject({
        applied: false,
        outdatedSessions: [],
        updates: [
          {
            action: 'update',
            command: update.split(' '),
            outcome: 'planned',
            verifiedVersion: null,
          },
        ],
      });
    }
  });

  test('confirmed, checks the vendors, updates, and names lagging sessions', async () => {
    const { agentId, commands, refreshes, result } = await runUpdate({
      confirm: true,
      target: 'codex',
    });
    expect(commands).toEqual([update]);
    expect(refreshes).toEqual([true]);
    expect(result.unwrap()).toMatchObject({
      applied: true,
      outdatedSessions: [
        {
          agentId,
          cli: 'codex',
          installedVersion: '1.1.0',
          launchedVersion: '1.0.0',
        },
      ],
      updates: [{ outcome: 'updated', verifiedVersion: '1.1.0' }],
    });
  });

  test('says so when the updater ran and changed nothing', async () => {
    const { result } = await runUpdate(
      { confirm: true },
      { verified: '1.0.0' }
    );
    expect(result.unwrap()).toMatchObject({
      updates: [{ outcome: 'unchanged' }],
    });
  });

  test('touches only the named CLI, and nothing that is current or manual', async () => {
    const reports = [
      reportOf(),
      reportOf({ cli: 'amber', path: '/a/amber' }),
      reportOf({ cli: 'claude', updateAvailable: false }),
      reportOf({ cli: 'agy', provenance: 'system' }),
      reportOf({ cli: 'rex' }),
    ];
    const one = await runUpdate(
      { confirm: true, target: 'amber' },
      { reports }
    );
    expect(one.commands).toEqual(['/a/amber self-update']);
    const all = await runUpdate({ confirm: true }, { reports });
    expect(all.commands).toEqual(['/a/amber self-update', update]);
    expect(all.result.unwrap()).toMatchObject({
      updates: [
        { action: 'update', cli: 'amber', outcome: 'updated' },
        { action: 'update', cli: 'codex', outcome: 'updated' },
        { action: 'none', cli: 'claude', outcome: 'unchanged' },
        { action: 'manual', cli: 'agy', outcome: 'unchanged' },
      ],
    });
  });

  test('fails when an updater fails, and still finishes the others', async () => {
    const { commands, result } = await runUpdate(
      { confirm: true },
      {
        reports: [reportOf({ cli: 'amber', path: '/a/amber' }), reportOf()],
        result: (line) => ({
          exitCode: line === update ? 0 : 7,
          outputTail: 'disk is full',
        }),
      }
    );
    expect(commands).toHaveLength(2);
    // The command line hides the message of an internal error.
    expect(result.isErr() && result.error).toBeInstanceOf(ConflictError);
    expect(result.isErr() && result.error.message).toBe(
      'amber: `/a/amber self-update` exited with 7\ndisk is full\nUpdated: codex 1.1.0'
    );
  });

  test('fails when the updated copy no longer reports a version', async () => {
    const { result } = await runUpdate({ confirm: true }, { verified: null });
    expect(result.isErr() && result.error.message).toContain(
      'no longer reports its version'
    );
  });
});
