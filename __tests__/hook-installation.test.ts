import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkInstalledHooks } from '../src/cli/doctor.js';
import { registeredHookEvents } from '../src/hooks/installation-config.js';
import {
  HookInstallationError,
  installHookCapture,
} from '../src/hooks/installation.js';

const temporaryDirectories: string[] = [];
const providers: readonly ('claude' | 'codex')[] = ['claude', 'codex'];
const claudeEventCount = registeredHookEvents('claude').length;
const codexEventCount = registeredHookEvents('codex').length;

const makeTemporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-hook-install-'));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const writeExecutable = (path: string): void => {
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
};

const setup = (root = makeTemporaryDirectory()) => {
  const homeDirectory = join(root, 'home with space');
  const runtimePath = join(root, 'bun runtime');
  const timeoutPath = join(root, 'gnu timeout');
  mkdirSync(join(homeDirectory, '.claude'), { recursive: true });
  mkdirSync(join(homeDirectory, '.codex'), { recursive: true });
  writeExecutable(runtimePath);
  writeExecutable(timeoutPath);
  return { homeDirectory, root, runtimePath, timeoutPath };
};

const installResult = (
  paths: ReturnType<typeof setup>,
  installedAt = new Date('2026-10-26T22:00:00.000Z'),
  beforeConfigWrite?: (provider: 'claude' | 'codex') => void,
  beforeManifestWrite?: () => void
) =>
  installHookCapture({
    artifacts: {
      bundle: new TextEncoder().encode('compiled collector'),
      runtimeConfig: new TextEncoder().encode('# empty runtime config\n'),
      wrapper: new TextEncoder().encode('#!/bin/sh\nexit 0\n'),
    },
    beforeConfigWrite,
    beforeManifestWrite,
    homeDirectory: paths.homeDirectory,
    installedAt,
    runtimePath: paths.runtimePath,
    sourceRevision: 'abc123',
    timeoutPath: paths.timeoutPath,
  });

const install = (
  paths: ReturnType<typeof setup>,
  installedAt = new Date('2026-10-26T22:00:00.000Z'),
  beforeConfigWrite?: (provider: 'claude' | 'codex') => void,
  beforeManifestWrite?: () => void
) =>
  installResult(
    paths,
    installedAt,
    beforeConfigWrite,
    beforeManifestWrite
  ).unwrap();

const providerConfigPath = (
  homeDirectory: string,
  provider: 'claude' | 'codex'
): string =>
  provider === 'claude'
    ? join(homeDirectory, '.claude/settings.json')
    : join(homeDirectory, '.codex/hooks.json');

const seedPriorInstallation = (homeDirectory: string) => {
  const installDirectory = join(
    homeDirectory,
    '.local/share/dispatch-next/hooks'
  );
  const bundlePath = join(installDirectory, 'hook-capture.js');
  const receiptPath = join(installDirectory, 'install-manifest.json');
  mkdirSync(installDirectory, { recursive: true });
  writeFileSync(bundlePath, 'prior bundle');
  writeFileSync(receiptPath, 'prior receipt\n');
  return { bundlePath, installDirectory, receiptPath };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// oxlint-disable-next-line arrow-body-style -- Keep the bitwise suppression local.
const fileMode = (path: string): number => {
  // oxlint-disable-next-line no-bitwise -- Permission bits are a bit mask.
  return statSync(path).mode & 0o777;
};

const readJsonObject = (path: string): Record<string, unknown> => {
  const value: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  if (!isObject(value)) {
    throw new Error(`expected JSON object at ${path}`);
  }
  return value;
};

const ownedCommands = (settings: Record<string, unknown>): string[] => {
  const commands: string[] = [];
  const { hooks } = settings;
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) {
    return commands;
  }
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) {
      continue;
    }
    for (const group of groups) {
      if (typeof group !== 'object' || group === null || Array.isArray(group)) {
        continue;
      }
      const handlers = group.hooks;
      if (!Array.isArray(handlers)) {
        continue;
      }
      for (const handler of handlers) {
        if (
          typeof handler === 'object' &&
          handler !== null &&
          !Array.isArray(handler) &&
          handler.statusMessage === 'Dispatch Next metadata capture' &&
          typeof handler.command === 'string'
        ) {
          commands.push(handler.command);
        }
      }
    }
  }
  return commands;
};

describe('global hook installation', () => {
  test('preserves unknown settings and handlers while adding provider events', () => {
    const paths = setup();
    const claudePath = join(paths.homeDirectory, '.claude/settings.json');
    const codexPath = join(paths.homeDirectory, '.codex/hooks.json');
    writeFileSync(
      claudePath,
      JSON.stringify({
        futureSetting: { enabled: true },
        hooks: {
          SessionStart: [
            {
              hooks: [{ command: 'existing claude', type: 'command' }],
              matcher: 'startup',
            },
          ],
        },
      })
    );
    writeFileSync(
      codexPath,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ custom: 1 }] }] } })
    );

    const report = install(paths);

    const claude = readJsonObject(claudePath);
    const codex = readJsonObject(codexPath);
    expect(claude.futureSetting).toEqual({ enabled: true });
    expect(claude.hooks).toHaveProperty(
      'SessionStart.0.hooks.0.command',
      'existing claude'
    );
    expect(codex.hooks).toHaveProperty('Stop.0.hooks.0.custom', 1);
    expect(ownedCommands(claude)).toHaveLength(claudeEventCount);
    expect(ownedCommands(codex)).toHaveLength(codexEventCount);
    expect(report.providers).toEqual(['claude', 'codex']);
    expect(ownedCommands(claude)[0]).toContain(
      `'${join(paths.homeDirectory, '.local/share/dispatch-next/hooks/hook-capture-wrapper.sh')}'`
    );
  });

  test('updates owned handlers in place and remains duplicate-free', () => {
    const paths = setup();
    install(paths);
    const firstClaude = readJsonObject(
      join(paths.homeDirectory, '.claude/settings.json')
    );
    const firstCommands = ownedCommands(firstClaude);
    const firstCodexCommands = ownedCommands(
      readJsonObject(join(paths.homeDirectory, '.codex/hooks.json'))
    );

    install(paths, new Date('2026-10-26T22:01:00.000Z'));
    expect(
      ownedCommands(
        readJsonObject(join(paths.homeDirectory, '.codex/hooks.json'))
      )
    ).toEqual(firstCodexCommands);

    chmodSync(paths.timeoutPath, 0o600);
    const replacementTimeout = join(paths.root, 'replacement timeout');
    writeExecutable(replacementTimeout);
    paths.timeoutPath = replacementTimeout;

    install(paths, new Date('2026-10-26T22:02:00.000Z'));

    const secondClaude = readJsonObject(
      join(paths.homeDirectory, '.claude/settings.json')
    );
    const secondCommands = ownedCommands(secondClaude);
    expect(secondCommands).toHaveLength(claudeEventCount);
    expect(new Set(secondCommands).size).toBe(1);
    expect(secondCommands[0]).toContain(`'${replacementTimeout}'`);
    expect(secondCommands[0]).not.toBe(firstCommands[0]);
  });

  test('preserves empty groups and trusted handler group order on update', () => {
    const paths = setup();
    const claudePath = join(paths.homeDirectory, '.claude/settings.json');
    const wrapperPath = join(
      paths.homeDirectory,
      '.local/share/dispatch-next/hooks/hook-capture-wrapper.sh'
    );
    writeFileSync(
      claudePath,
      JSON.stringify({
        hooks: {
          Stop: [
            { hooks: [], matcher: 'preserve-empty' },
            {
              hooks: [{ command: 'trusted existing', type: 'command' }],
              matcher: 'trusted',
            },
            {
              hooks: [
                {
                  command: `/bin/sh '${wrapperPath}' stale definition`,
                  type: 'command',
                },
              ],
            },
          ],
        },
      })
    );

    install(paths);

    const settings = readJsonObject(claudePath);
    expect(settings.hooks).toHaveProperty('Stop.0', {
      hooks: [],
      matcher: 'preserve-empty',
    });
    expect(settings.hooks).toHaveProperty('Stop.1', {
      hooks: [{ command: 'trusted existing', type: 'command' }],
      matcher: 'trusted',
    });
    expect(settings.hooks).toHaveProperty(
      'Stop.2.hooks.0.statusMessage',
      'Dispatch Next metadata capture'
    );
  });

  test('rejects malformed configuration before writing installation state', () => {
    const paths = setup();
    const claudePath = join(paths.homeDirectory, '.claude/settings.json');
    writeFileSync(claudePath, '{broken');

    const result = installResult(paths);
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) {
      throw new Error('expected failed installation');
    }
    expect(result.error).toBeInstanceOf(HookInstallationError);
    expect(readFileSync(claudePath, 'utf-8')).toBe('{broken');
    expect(
      existsSync(join(paths.homeDirectory, '.local/share/dispatch-next/hooks'))
    ).toBe(false);
  });

  test('rejects existing config symlinks before any installation mutation', () => {
    for (const provider of providers) {
      const paths = setup();
      const linkedConfig = providerConfigPath(paths.homeDirectory, provider);
      const otherProvider = provider === 'claude' ? 'codex' : 'claude';
      const otherConfig = providerConfigPath(
        paths.homeDirectory,
        otherProvider
      );
      const target = join(paths.root, `${provider}-target.json`);
      const targetContents = `{"provider":"${provider}"}\n`;
      const otherContents = `{"provider":"${otherProvider}"}\n`;
      const prior = seedPriorInstallation(paths.homeDirectory);
      writeFileSync(target, targetContents);
      writeFileSync(otherConfig, otherContents);
      symlinkSync(target, linkedConfig);

      const result = installResult(paths);

      expect(result.isErr()).toBe(true);
      if (!result.isErr()) {
        throw new Error('expected failed installation');
      }
      expect(result.error.completedProviders).toEqual([]);
      expect(result.error.message).toContain('symbolic link');
      expect(lstatSync(linkedConfig).isSymbolicLink()).toBe(true);
      expect(readlinkSync(linkedConfig)).toBe(target);
      expect(readFileSync(target, 'utf-8')).toBe(targetContents);
      expect(readFileSync(otherConfig, 'utf-8')).toBe(otherContents);
      expect(readFileSync(prior.bundlePath, 'utf-8')).toBe('prior bundle');
      expect(readFileSync(prior.receiptPath, 'utf-8')).toBe('prior receipt\n');
      expect(existsSync(join(prior.installDirectory, 'backups'))).toBe(false);
    }
  });

  test('rejects dangling config symlinks before any installation mutation', () => {
    for (const provider of providers) {
      const paths = setup();
      const linkedConfig = providerConfigPath(paths.homeDirectory, provider);
      const otherProvider = provider === 'claude' ? 'codex' : 'claude';
      const otherConfig = providerConfigPath(
        paths.homeDirectory,
        otherProvider
      );
      const missingTarget = join(paths.root, `${provider}-missing.json`);
      const otherContents = `{"provider":"${otherProvider}"}\n`;
      const prior = seedPriorInstallation(paths.homeDirectory);
      writeFileSync(otherConfig, otherContents);
      symlinkSync(missingTarget, linkedConfig);

      const result = installResult(paths);

      expect(result.isErr()).toBe(true);
      if (!result.isErr()) {
        throw new Error('expected failed installation');
      }
      expect(result.error.completedProviders).toEqual([]);
      expect(result.error.message).toContain('symbolic link');
      expect(lstatSync(linkedConfig).isSymbolicLink()).toBe(true);
      expect(readlinkSync(linkedConfig)).toBe(missingTarget);
      expect(existsSync(missingTarget)).toBe(false);
      expect(readFileSync(otherConfig, 'utf-8')).toBe(otherContents);
      expect(readFileSync(prior.bundlePath, 'utf-8')).toBe('prior bundle');
      expect(readFileSync(prior.receiptPath, 'utf-8')).toBe('prior receipt\n');
      expect(existsSync(join(prior.installDirectory, 'backups'))).toBe(false);
    }
  });

  test('detects concurrent configuration edits without overwriting them', () => {
    const paths = setup();
    const codexPath = join(paths.homeDirectory, '.codex/hooks.json');
    writeFileSync(codexPath, '{}\n');

    const result = installResult(
      paths,
      new Date('2026-10-26T22:02:00.000Z'),
      (provider) => {
        if (provider === 'codex') {
          writeFileSync(codexPath, '{"concurrent":true}\n');
        }
      }
    );

    expect(result.isErr()).toBe(true);
    if (!result.isErr()) {
      throw new Error('expected failed installation');
    }
    const { error } = result;
    expect(error).toBeInstanceOf(HookInstallationError);
    expect(error.completedProviders).toEqual(['claude']);
    expect(
      ownedCommands(
        readJsonObject(join(paths.homeDirectory, '.claude/settings.json'))
      )
    ).toHaveLength(claudeEventCount);
    expect(readFileSync(codexPath, 'utf-8')).toBe('{"concurrent":true}\n');

    install(paths, new Date('2026-10-26T22:03:00.000Z'));
    expect(ownedCommands(readJsonObject(codexPath))).toHaveLength(
      codexEventCount
    );
  });

  test('reports committed providers when the final manifest write fails', () => {
    const paths = setup();
    const manifestPath = join(
      paths.homeDirectory,
      '.local/share/dispatch-next/hooks/install-manifest.json'
    );
    const result = installResult(
      paths,
      new Date('2026-10-26T22:04:00.000Z'),
      undefined,
      () => mkdirSync(manifestPath)
    );

    expect(result.isErr()).toBe(true);
    if (!result.isErr()) {
      throw new Error('expected failed installation');
    }
    const { error } = result;
    expect(error).toBeInstanceOf(HookInstallationError);
    expect(error.completedProviders).toEqual(['claude', 'codex']);
    expect(
      ownedCommands(
        readJsonObject(join(paths.homeDirectory, '.claude/settings.json'))
      )
    ).toHaveLength(claudeEventCount);
    expect(
      ownedCommands(
        readJsonObject(join(paths.homeDirectory, '.codex/hooks.json'))
      )
    ).toHaveLength(codexEventCount);
  });

  test('rejects a config edit made after provider commits', () => {
    const paths = setup();
    const codexPath = join(paths.homeDirectory, '.codex/hooks.json');
    const concurrentContents = '{"concurrent":true}\n';

    const result = installResult(
      paths,
      new Date('2026-10-26T22:05:00.000Z'),
      undefined,
      () => writeFileSync(codexPath, concurrentContents)
    );

    expect(result.isErr()).toBe(true);
    if (!result.isErr()) {
      throw new Error('expected failed installation');
    }
    expect(result.error).toBeInstanceOf(HookInstallationError);
    expect(result.error.completedProviders).toEqual(['claude', 'codex']);
    expect(readFileSync(codexPath, 'utf-8')).toBe(concurrentContents);
    expect(
      existsSync(
        join(
          paths.homeDirectory,
          '.local/share/dispatch-next/hooks/install-manifest.json'
        )
      )
    ).toBe(false);
  });

  test('archives and invalidates a prior manifest before a failed update', () => {
    const paths = setup();
    const first = install(paths);
    const manifestPath = join(first.installDirectory, 'install-manifest.json');
    const priorManifest = readFileSync(manifestPath);
    const codexPath = join(paths.homeDirectory, '.codex/hooks.json');
    const concurrentContents = '{"concurrent":"after-update"}\n';

    const result = installHookCapture({
      artifacts: {
        bundle: new TextEncoder().encode('new compiled collector'),
        runtimeConfig: new TextEncoder().encode('# replacement config\n'),
        wrapper: new TextEncoder().encode('#!/bin/sh\nexit 0\n'),
      },
      beforeManifestWrite: () => writeFileSync(codexPath, concurrentContents),
      homeDirectory: paths.homeDirectory,
      installedAt: new Date('2026-10-26T22:06:00.000Z'),
      runtimePath: paths.runtimePath,
      sourceRevision: 'def456',
      timeoutPath: paths.timeoutPath,
    });

    expect(result.isErr()).toBe(true);
    if (!result.isErr()) {
      throw new Error('expected failed installation');
    }
    expect(result.error.completedProviders).toEqual(['claude', 'codex']);
    expect(readFileSync(codexPath, 'utf-8')).toBe(concurrentContents);
    expect(existsSync(manifestPath)).toBe(false);
    const archivedManifest = join(
      first.installDirectory,
      'backups/20261026T220600Z/install-manifest.previous.json'
    );
    expect(readFileSync(archivedManifest)).toEqual(priorManifest);
    expect(fileMode(archivedManifest)).toBe(0o600);
  });

  test('creates private artifacts, scoped backups, and a manifest', () => {
    const paths = setup();
    const claudePath = join(paths.homeDirectory, '.claude/settings.json');
    writeFileSync(claudePath, '{"existing":true}\n', { mode: 0o644 });

    const report = install(paths);

    expect(fileMode(report.installDirectory)).toBe(0o700);
    expect(fileMode(join(report.installDirectory, 'hook-capture.js'))).toBe(
      0o600
    );
    expect(
      fileMode(join(report.installDirectory, 'hook-capture.bunfig.toml'))
    ).toBe(0o600);
    expect(
      fileMode(join(report.installDirectory, 'hook-capture-wrapper.sh'))
    ).toBe(0o700);
    expect(fileMode(report.backupDirectory)).toBe(0o700);
    expect(fileMode(join(report.backupDirectory, 'claude.json'))).toBe(0o600);
    expect(
      fileMode(join(report.installDirectory, 'install-manifest.json'))
    ).toBe(0o600);
    expect(
      readFileSync(join(report.backupDirectory, 'claude.json'), 'utf-8')
    ).toBe('{"existing":true}\n');
    const manifest = readJsonObject(
      join(report.installDirectory, 'install-manifest.json')
    );
    expect(manifest.artifacts).toEqual({
      bundleSha256:
        'fa3bc4124b8e2495ebb0546f8a494e4397d63ef620cbcb6e373e47b4497a7605',
      runtimeConfigSha256:
        'ba862c9e90dd46f38a55642a0f07f91a44bf8a3b9d66415911e819bd261a471e',
      wrapperSha256:
        '306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb',
    });
  });

  test('preserves existing rex skill setup --agent codex hooks and unrelated settings across installs', () => {
    const paths = setup();
    const codexPath = join(paths.homeDirectory, '.codex/hooks.json');
    const rexCodexSessionStartGroup = {
      hooks: [
        {
          command: 'rex hook session-start --agent codex',
          timeout: 5,
          type: 'command',
        },
      ],
    };
    const rexCodexPromptGroup = {
      hooks: [
        {
          command: 'rex hook user-prompt-submit --agent codex',
          timeout: 5,
          type: 'command',
        },
      ],
    };
    const rexCodexStopGroup = {
      hooks: [
        {
          command: 'rex hook stop --agent codex',
          timeout: 5,
          type: 'command',
        },
      ],
    };
    const rexCodexSubagentGroup = {
      hooks: [
        {
          command: 'rex hook subagent-start --agent codex',
          timeout: 5,
          type: 'command',
        },
      ],
    };
    writeFileSync(
      codexPath,
      JSON.stringify(
        {
          hooks: {
            SessionStart: [rexCodexSessionStartGroup],
            Stop: [rexCodexStopGroup],
            SubagentStart: [rexCodexSubagentGroup],
            UserPromptSubmit: [rexCodexPromptGroup],
          },
          unrelatedCodexSetting: { preserve: true },
        },
        null,
        2
      )
    );

    install(paths, new Date('2026-12-09T00:00:00.000Z'));
    // Re-running install must also keep every Rex hook group intact and duplicate-free.
    install(paths, new Date('2026-12-09T00:01:00.000Z'));

    const codex = readJsonObject(codexPath);
    expect(codex.unrelatedCodexSetting).toEqual({ preserve: true });
    expect(codex.hooks).toHaveProperty(
      'SessionStart.0',
      rexCodexSessionStartGroup
    );
    expect(codex.hooks).toHaveProperty(
      'UserPromptSubmit.0',
      rexCodexPromptGroup
    );
    expect(codex.hooks).toHaveProperty('Stop.0', rexCodexStopGroup);
    expect(codex.hooks).toHaveProperty('SubagentStart', [
      rexCodexSubagentGroup,
    ]);
    expect(codex.hooks).toHaveProperty(
      'SessionStart.1.hooks.0.statusMessage',
      'Dispatch Next metadata capture'
    );
    expect(codex.hooks).toHaveProperty(
      'UserPromptSubmit.1.hooks.0.statusMessage',
      'Dispatch Next metadata capture'
    );
    expect(codex.hooks).toHaveProperty(
      'Stop.1.hooks.0.statusMessage',
      'Dispatch Next metadata capture'
    );
    expect(ownedCommands(codex)).toHaveLength(codexEventCount);
  });

  test('prunes retired Dispatch-owned Codex handlers on upgrade while preserving unrelated hooks', () => {
    const paths = setup();
    const codexPath = join(paths.homeDirectory, '.codex/hooks.json');
    const wrapperPath = join(
      paths.homeDirectory,
      '.local/share/dispatch-next/hooks/hook-capture-wrapper.sh'
    );
    const staleDispatchHandler = (event: string) => ({
      hooks: [
        {
          ...(event === 'SessionEnd' ? {} : { async: true }),
          command: `/bin/sh '${wrapperPath}' /old/bun /old/hook-capture.js codex /old/timeout >/dev/null 2>&1 || :`,
          statusMessage: 'Dispatch Next metadata capture',
          timeout: 2,
          type: 'command',
        },
      ],
    });
    const unrelatedSessionEnd = {
      hooks: [
        {
          command: 'rex hook session-end --agent codex',
          timeout: 5,
          type: 'command',
        },
      ],
    };

    // Seed legacy 7-event Codex installation with stale /old/bun paths.
    writeFileSync(
      codexPath,
      JSON.stringify(
        {
          hooks: {
            Interrupt: [staleDispatchHandler('Interrupt')],
            PostToolUse: [staleDispatchHandler('PostToolUse')],
            PreToolUse: [staleDispatchHandler('PreToolUse')],
            SessionEnd: [
              unrelatedSessionEnd,
              staleDispatchHandler('SessionEnd'),
            ],
            SessionStart: [staleDispatchHandler('SessionStart')],
            Stop: [staleDispatchHandler('Stop')],
            UserPromptSubmit: [staleDispatchHandler('UserPromptSubmit')],
          },
        },
        null,
        2
      )
    );

    install(paths, new Date('2026-12-09T01:00:00.000Z'));

    const codex = readJsonObject(codexPath);
    const commands = ownedCommands(codex);
    expect(commands).toHaveLength(codexEventCount);
    expect(commands.every((cmd) => !cmd.includes('/old/bun'))).toBe(true);
    expect(commands.every((cmd) => cmd.includes(paths.runtimePath))).toBe(true);
    expect(codex.hooks).not.toHaveProperty('Interrupt');
    expect(codex.hooks).toHaveProperty('SessionEnd', [unrelatedSessionEnd]);
  });
});

describe('doctor check of installed hooks', () => {
  test('passes a complete installation, including paths that need quoting', () => {
    const paths = setup();
    install(paths);
    expect(checkInstalledHooks(paths.homeDirectory)).toEqual({
      detail: 'Dispatch hooks ready for: codex, claude',
      name: 'hooks',
      status: 'pass',
    });
  });

  test('reports each file that the installed command needs and cannot use', () => {
    const paths = setup(join(makeTemporaryDirectory(), "it's here"));
    const { installDirectory } = install(paths);
    const check = () => checkInstalledHooks(paths.homeDirectory);

    rmSync(paths.runtimePath);
    expect(check()).toMatchObject({ status: 'fail' });
    expect(check().detail).toContain(paths.runtimePath);
    expect(check().detail).toContain('dispatch setup codex');
    writeExecutable(paths.runtimePath);

    chmodSync(paths.timeoutPath, 0o600);
    expect(check()).toMatchObject({ status: 'fail' });
    expect(check().detail).toContain(paths.timeoutPath);
    chmodSync(paths.timeoutPath, 0o700);

    for (const file of [
      'hook-capture-wrapper.sh',
      'hook-capture.js',
      'hook-capture.bunfig.toml',
    ]) {
      const path = join(installDirectory, file);
      const contents = readFileSync(path);
      rmSync(path);
      expect(check()).toMatchObject({ status: 'fail' });
      expect(check().detail).toContain(path);
      writeFileSync(path, contents);
    }
    expect(check()).toMatchObject({ status: 'pass' });
  });

  test('does not take other settings for installed hooks', () => {
    const paths = setup();
    const settingsPath = join(paths.homeDirectory, '.claude/settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({ permissions: { allow: ['Bash(dispatch list)'] } })
    );
    expect(checkInstalledHooks(paths.homeDirectory)).toMatchObject({
      status: 'warn',
    });
    expect(checkInstalledHooks(paths.homeDirectory).detail).toContain(
      'No Dispatch hooks detected'
    );

    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ command: 'bun hook-capture.ts' }] }] },
      })
    );
    expect(checkInstalledHooks(paths.homeDirectory)).toMatchObject({
      status: 'warn',
    });
    writeFileSync(settingsPath, '{');
    expect(checkInstalledHooks(paths.homeDirectory).detail).toContain(
      'not valid JSON'
    );
  });
});
