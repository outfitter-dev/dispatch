import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { trailsOverlays } from '../src/app.js';
import { readDispatchVersion } from '../src/cli/help.js';
import { renderSkill } from '../src/cli/skill.js';
import {
  mergeHookSettings,
  registeredHookEvents,
} from '../src/hooks/installation-config.js';
import type { HookProvider } from '../src/hooks/installation-config.js';
import { installHookCapture } from '../src/hooks/installation.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const pluginRoot = join(repoRoot, 'plugins', 'dispatch');
const captureScript = join(pluginRoot, 'hooks', 'capture.sh');

const manifestSchema = z.object({
  hooks: z.string(),
  name: z.string(),
  skills: z.string(),
  version: z.string(),
});
const hooksSchema = z.object({
  hooks: z.record(
    z.string(),
    z.array(
      z.object({ hooks: z.array(z.record(z.string(), z.unknown())).length(1) })
    )
  ),
});
const marketplaceSchema = z.object({
  plugins: z.array(z.object({ name: z.string(), source: z.unknown() })),
});

const readJson = (...path: readonly string[]): unknown =>
  JSON.parse(readFileSync(join(...path), 'utf-8'));

const clients = [
  { provider: 'claude', root: 'CLAUDE_PLUGIN_ROOT' },
  { provider: 'codex', root: 'PLUGIN_ROOT' },
] as const satisfies readonly { provider: HookProvider; root: string }[];

/** The handlers that `dispatch setup codex` registers for a client. */
const installedHandlers = (provider: HookProvider) => {
  const settings: Record<string, unknown> = {};
  mergeHookSettings({
    bundlePath: '/b',
    provider,
    runtimePath: '/r',
    settings,
    timeoutPath: '/t',
    wrapperPath: '/w',
  });
  return hooksSchema.parse(settings).hooks;
};

describe('client plugin packages', () => {
  test.each(clients)(
    'register the hooks that setup installs for $provider',
    ({ provider, root }) => {
      const manifest = manifestSchema.parse(
        readJson(pluginRoot, `.${provider}-plugin`, 'plugin.json')
      );
      expect(manifest.name).toBe('dispatch');
      expect(manifest.version).toBe(readDispatchVersion());

      const { hooks } = hooksSchema.parse(readJson(pluginRoot, manifest.hooks));
      const installed = installedHandlers(provider);
      expect(Object.keys(hooks)).toEqual([...registeredHookEvents(provider)]);
      for (const [event, groups] of Object.entries(hooks)) {
        const { statusMessage: _, ...handler } =
          installed[event]?.[0]?.hooks[0] ?? {};
        expect(groups).toEqual([
          {
            hooks: [
              {
                ...handler,
                command: `/bin/sh "\${${root}}/hooks/capture.sh" ${provider} >/dev/null 2>&1 || :`,
              },
            ],
          },
        ]);
      }
    }
  );

  test('leave out the hooks file that both clients would load', () => {
    expect(
      [...new Bun.Glob('*').scanSync(join(pluginRoot, 'hooks'))].toSorted()
    ).toEqual(['capture.sh', 'claude.json', 'codex.json']);
  });

  test('are listed by both marketplaces', () => {
    const [claude] = marketplaceSchema.parse(
      readJson(repoRoot, '.claude-plugin', 'marketplace.json')
    ).plugins;
    const [codex] = marketplaceSchema.parse(
      readJson(repoRoot, '.agents', 'plugins', 'marketplace.json')
    ).plugins;
    expect(claude).toEqual({ name: 'dispatch', source: './plugins/dispatch' });
    expect(codex).toEqual({
      name: 'dispatch',
      source: { path: './plugins/dispatch', source: 'local' },
    });
  });

  test('carry the skill that the command prints', () => {
    const frontmatter = (text: string) =>
      z
        .object({ description: z.string(), name: z.string() })
        .parse(Bun.YAML.parse(text.split('---\n')[1] ?? ''));
    const packaged = readFileSync(
      join(pluginRoot, 'skills', 'dispatch', 'SKILL.md'),
      'utf-8'
    );
    const printed = renderSkill({
      overlays: trailsOverlays,
      version: readDispatchVersion(),
    }).unwrap();
    expect(frontmatter(packaged)).toEqual(frontmatter(printed));
    expect(packaged).toContain('Run `dispatch skill` before');
  });
});

describe('the plugin hook', () => {
  let home = '';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dispatch-plugin-'));
  });

  afterEach(() => {
    rmSync(home, { force: true, recursive: true });
  });

  /** Puts `dispatch` on PATH the way Homebrew does, as a chain of links. */
  const linkDispatch = (): string => {
    const cellar = join(home, 'cellar');
    const bin = join(home, 'bin');
    mkdirSync(cellar);
    mkdirSync(bin);
    symlinkSync(join(repoRoot, 'bin', 'cli.ts'), join(cellar, 'dispatch'));
    symlinkSync('../cellar/dispatch', join(bin, 'dispatch'));
    return bin;
  };

  const fire = (
    provider: string,
    bin?: string,
    env: Readonly<Record<string, string>> = {}
  ) => {
    const state = join(home, 'state');
    const ran = Bun.spawnSync(['/bin/sh', captureScript, provider], {
      env: {
        ...env,
        DISPATCH_HOOK_STATE_DIR: state,
        HOME: home,
        PATH: [
          ...(bin === undefined ? [] : [bin]),
          dirname(process.execPath),
          '/usr/bin',
          '/bin',
        ].join(':'),
      },
      stderr: 'pipe',
      stdin: Buffer.from(
        JSON.stringify({
          cwd: home,
          hook_event_name: 'Stop',
          session_id: 'session-1',
        })
      ),
      stdout: 'pipe',
    });
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.toString() + ran.stderr.toString()).toBe('');
    return existsSync(state)
      ? readdirSync(state)
          .map((name) => readFileSync(join(state, name), 'utf-8'))
          .join('')
      : '';
  };

  test.each(['claude', 'codex'])('records an event of %s', (provider) => {
    const recorded = fire(provider, linkDispatch());
    expect(JSON.parse(recorded)).toMatchObject({
      hook_event_name: 'Stop',
      session_id: 'session-1',
      source: provider,
    });
  });

  const installHooks = () => {
    const bytes = new TextEncoder().encode('installed');
    installHookCapture({
      artifacts: { bundle: bytes, runtimeConfig: bytes, wrapper: bytes },
      homeDirectory: home,
      installedAt: new Date(),
      runtimePath: '/bin/sh',
      sourceRevision: 'abc123',
      timeoutPath: '/bin/sh',
    }).unwrap();
  };

  test('leaves capture for claude to the hooks that setup installed', () => {
    const bin = linkDispatch();
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(home, '.codex'));
    installHooks();
    expect(fire('claude', bin)).toBe('');

    // A client with its own configuration folder does not read those hooks.
    const own = { CLAUDE_CONFIG_DIR: join(home, 'elsewhere') };
    expect(fire('claude', bin, own)).not.toBe('');
  });

  test('captures for codex beside hooks that may not be reviewed', () => {
    const bin = linkDispatch();
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(home, '.codex'));
    installHooks();
    expect(fire('codex', bin)).not.toBe('');
  });

  test.each([
    'hook-capture-wrapper.sh',
    'hook-capture.js',
    'hook-capture.bunfig.toml',
  ])('captures when the installed %s is gone', (name) => {
    const bin = linkDispatch();
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(home, '.codex'));
    installHooks();
    rmSync(join(home, '.local/share/dispatch-next/hooks', name));
    expect(fire('claude', bin)).not.toBe('');
  });

  test('does nothing for an unknown client or without Dispatch', () => {
    expect(fire('other', linkDispatch())).toBe('');
    expect(fire('claude')).toBe('');
  });
});
