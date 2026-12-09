import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  bundledRexAmberPluginPath,
  bundledRexPaletteLuaPath,
  loadBundledRexAmberPluginLua,
  REX_PALETTE_ACTIONS,
  validateRexPaletteLua,
} from '../src/runtime/rex-palette.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(
  /\/$/,
  ''
);
const REX_AVAILABLE = Bun.which('rex') !== null;
const LUA_BIN = Bun.which('luajit') ?? Bun.which('lua');
const AMBER_LUA_PATH = '/opt/homebrew/opt/amber-rex/libexec/amber.lua';
const AMBER_AVAILABLE = existsSync(AMBER_LUA_PATH);

const escapeLuaString = (value: string): string =>
  value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');

const waitForSocket = async (
  socketPath: string,
  timeoutMs = 5000
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) {
      return true;
    }
    await setTimeout(25);
  }
  return false;
};

describe('Dispatch Amber plugin (DIS-163)', () => {
  test('rex/lua/dispatch/init.lua conforms to Amber M.setup(opts, ctx) with zero top-level side effects', () => {
    const pluginPath = bundledRexAmberPluginPath();
    expect(pluginPath.endsWith('/rex/lua/dispatch/init.lua')).toBe(true);
    expect(existsSync(pluginPath)).toBe(true);

    const source = loadBundledRexAmberPluginLua();
    const validation = validateRexPaletteLua(source);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
    expect(validation.discoveredActions).toHaveLength(7);

    // Every `rex.action` call must occur inside `function M.setup(opts, ctx)`, never at top level.
    const setupIndex = source.indexOf('function M.setup(opts, ctx)');
    expect(setupIndex).toBeGreaterThan(0);
    const beforeSetupCode = source
      .slice(0, setupIndex)
      .replaceAll(/--[^\n]*/g, '');
    expect(beforeSetupCode).not.toContain('rex.action');
    expect(beforeSetupCode).not.toContain('rex.bind');
    expect(beforeSetupCode).not.toContain('rex.call');

    // Unified `dispatch` binary default + `dashboard` subcommand (never hardcoding `bin/tui.ts`).
    expect(source).toContain('dispatch_cmd = { "dispatch" }');
    expect(source).toContain('{ "dashboard" }');
    expect(source).not.toContain('bin/tui.ts');
    expect(source).toContain('cfg.tui_bin');
    expect(source).toContain('cfg.station_id');
    expect(source.trimEnd().endsWith('return M')).toBe(true);
  });

  test('fixtures/rex-palette/init.lua is a thin backward-compat shim and rex/README.md documents Amber setup', () => {
    const shimPath = bundledRexPaletteLuaPath();
    const shimSource = readFileSync(shimPath, 'utf-8');
    const shimLines = shimSource.trim().split('\n');
    expect(shimLines.length).toBeLessThanOrEqual(25);
    expect(shimSource).toContain('rex/lua/dispatch/init.lua');
    expect(shimSource).toContain('DISPATCH_REX_PALETTE');
    expect(shimSource).toContain('.setup(');

    const readmePath = join(REPO_ROOT, 'rex', 'README.md');
    expect(existsSync(readmePath)).toBe(true);
    const readme = readFileSync(readmePath, 'utf-8');
    expect(readme).toContain(
      '{ "outfitter-dev/dispatch", main = "dispatch", opts = {} }'
    );
    expect(readme).toContain('amber install');
    for (const action of REX_PALETTE_ACTIONS) {
      expect(readme).toContain(action.rexActionName);
    }
  });

  test.skipIf(LUA_BIN === null)(
    'require("dispatch") has zero side effects, M.setup is idempotent, and opts/fallbacks resolve cleanly in Lua',
    () => {
      const luaScript = `
        package.path = "${escapeLuaString(join(REPO_ROOT, 'rex', 'lua'))}/?/init.lua;" .. package.path
        local registered = {}
        local exec_calls = {}
        _G.rex = {
          action = function(spec)
            registered[#registered + 1] = spec
          end,
          exec = setmetatable({}, {
            __call = function(_, argv, opts)
              exec_calls[#exec_calls + 1] = argv
              return { code = 0, ok = true, stdout = '{"action":"created","layerId":"layer:1","blockId":"block:1"}', stderr = "" }
            end,
          }),
          json = {
            decode = function(s) return { raw = s } end,
          },
        }

        local mod = require("dispatch")
        assert(type(mod) == "table", "require('dispatch') must return a table")
        assert(type(mod.setup) == "function", "module must expose setup(opts, ctx)")
        assert(#registered == 0, "require('dispatch') must not call rex.action at top level")

        -- First setup call registers all 7 actions with title, description, and typed args.
        mod.setup({ host_id = "ho_first", server = "unix:///tmp/first.sock" }, { dir = "/tmp/plugin", module_dir = "/tmp/plugin" })
        assert(#registered == 7, "expected 7 actions, got " .. tostring(#registered))
        local by_name = {}
        for _, spec in ipairs(registered) do
          assert(type(spec.name) == "string" and #spec.name > 0, "missing action name")
          assert(type(spec.title) == "string" and #spec.title > 0, "missing title for " .. spec.name)
          assert(type(spec.description) == "string" and #spec.description > 0, "missing description for " .. spec.name)
          assert(type(spec.args) == "table", "missing typed args table for " .. spec.name)
          for arg_k, arg_v in pairs(spec.args) do
            assert(type(arg_k) == "string" and type(arg_v) == "string", "invalid arg type for " .. spec.name)
          end
          by_name[spec.name] = spec
        end

        -- Second setup call is idempotent (no duplicate rex.action registrations) and updates opts.
        mod.setup({ station_id = "ho_second", server = "unix:///tmp/second.sock" }, { dir = "/tmp/plugin2" })
        assert(#registered == 7, "repeated setup must not re-register actions in same rex runtime")

        -- Default dispatch_bin uses "dispatch" + "dashboard" subcommand with station_id fallback.
        by_name.dispatch_attention_queue.run({ session_id = "session:1" }, {})
        local argv1 = exec_calls[1]
        assert(argv1[1] == "dispatch", "expected default dispatch bin, got " .. tostring(argv1[1]))
        assert(argv1[2] == "dashboard", "expected dashboard subcommand, got " .. tostring(argv1[2]))
        local joined1 = table.concat(argv1, " ")
        assert(joined1:find("--host-id ho_second", 1, true), "expected station_id fallback: " .. joined1)
        assert(joined1:find("--server unix:///tmp/second.sock", 1, true), "expected updated server: " .. joined1)
        assert(joined1:find("--label dispatch-attention-queue", 1, true), "expected distinct attention label: " .. joined1)

        -- Explicit repo_dir falls back to { bun_bin, repo_dir .. "/bin/cli.ts" }.
        mod.setup({ bun_bin = "/custom/bun", repo_dir = "/custom/repo", server = "unix:///tmp/r.sock" })
        by_name.dispatch_attention_queue.run({ session_id = "session:1" }, {})
        local argv2 = exec_calls[2]
        assert(argv2[1] == "/custom/bun", "expected custom bun_bin, got " .. tostring(argv2[1]))
        assert(argv2[2] == "/custom/repo/bin/cli.ts", "expected repo cli.ts, got " .. tostring(argv2[2]))
        assert(argv2[3] == "dashboard", "expected dashboard subcommand, got " .. tostring(argv2[3]))

        -- Explicit tui_bin override routes to toggle-dashboard.
        mod.setup({ bun_bin = "/custom/bun", tui_bin = "/custom/tui.ts", server = "unix:///tmp/t.sock" })
        by_name.dispatch_attention_queue.run({ session_id = "session:1" }, {})
        local argv3 = exec_calls[3]
        assert(argv3[1] == "/custom/bun", "expected bun_bin for tui_bin override")
        assert(argv3[2] == "/custom/tui.ts", "expected explicit tui_bin")
        assert(argv3[3] == "toggle-dashboard", "expected toggle-dashboard for explicit tui_bin")
      `;

      if (LUA_BIN === null) {
        return;
      }
      const run = Bun.spawnSync([LUA_BIN, '-e', luaScript], {
        stderr: 'pipe',
        stdout: 'pipe',
      });
      expect(run.stderr.toString('utf-8')).toBe('');
      expect(run.exitCode).toBe(0);
    }
  );

  test.skipIf(!REX_AVAILABLE)(
    'rex config check passes with zero warnings across repeated M.setup calls',
    () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-rex-idemp-'));
      try {
        const configPath = join(tempDir, 'init.lua');
        writeFileSync(
          configPath,
          [
            `local plugin = dofile("${escapeLuaString(bundledRexAmberPluginPath())}")`,
            'assert(type(plugin) == "table" and type(plugin.setup) == "function")',
            'plugin.setup({ host_id = "ho_01first" }, { dir = "/tmp/a" })',
            'plugin.setup({ station_id = "ho_01second", actor_id = "rs_01test" }, { dir = "/tmp/b" })',
            '',
          ].join('\n'),
          'utf-8'
        );

        const check = Bun.spawnSync(['rex', 'config', 'check', configPath], {
          stderr: 'pipe',
          stdout: 'pipe',
        });
        const stdout = check.stdout.toString('utf-8');
        const stderr = check.stderr.toString('utf-8');
        expect(check.exitCode).toBe(0);
        expect(stdout).toContain('actions: 7');
        expect(`${stdout}${stderr}`).not.toContain('already defined');
      } finally {
        rmSync(tempDir, { force: true, recursive: true });
      }
    }
  );

  test.skipIf(!REX_AVAILABLE || !AMBER_AVAILABLE)(
    'isolated Amber integration: rex config check passes and Amber reports all 7 dispatch_* actions loaded',
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-amber-live-'));
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'rex-state');
      const endpoint = `unix://${socketPath}`;
      const configPath = join(tempDir, 'init.lua');
      let proc: ReturnType<typeof Bun.spawn> | null = null;

      try {
        writeFileSync(
          configPath,
          [
            `local amber = dofile("${escapeLuaString(AMBER_LUA_PATH)}")`,
            'amber.setup({',
            `  root = "${escapeLuaString(join(tempDir, 'plugins'))}",`,
            `  lockfile = "${escapeLuaString(join(tempDir, 'amber-lock.json'))}",`,
            '  plugins = {',
            '    {',
            '      "outfitter-dev/dispatch",',
            `      path = "${escapeLuaString(REPO_ROOT)}",`,
            '      main = "dispatch",',
            '      opts = {',
            '        host_id = "ho_01ambertest",',
            '        actor_id = "rs_01ambertest",',
            '      },',
            '    },',
            '  },',
            '})',
            '',
          ].join('\n'),
          'utf-8'
        );

        // 1. `rex config check` succeeds with 0 errors and registers Amber (7) + Dispatch (7) = 14 actions.
        const check = Bun.spawnSync(['rex', 'config', 'check', configPath], {
          stderr: 'pipe',
          stdout: 'pipe',
        });
        const checkOut = check.stdout.toString('utf-8');
        const checkErr = check.stderr.toString('utf-8');
        expect(check.exitCode).toBe(0);
        expect(checkOut).toContain('actions: 14');
        expect(`${checkOut}${checkErr}`).not.toContain('already defined');

        // 2. Start isolated ephemeral Rex server with Amber config and verify `amber op=info`.
        proc = Bun.spawn(
          [
            'rex',
            'server',
            'run',
            '--listen',
            endpoint,
            '--state-dir',
            stateDir,
            '--restore=false',
            '--config',
            configPath,
          ],
          { stderr: 'pipe', stdout: 'ignore' }
        );
        expect(await waitForSocket(socketPath)).toBe(true);

        const infoRun = Bun.spawnSync(
          ['rex', 'do', '--server', endpoint, 'amber', 'op=info', '--json'],
          { stderr: 'pipe', stdout: 'pipe' }
        );
        expect(infoRun.exitCode).toBe(0);

        const info = JSON.parse(infoRun.stdout.toString('utf-8')) as {
          actions: {
            args?: string;
            category?: string;
            description?: string;
            kind?: string;
            name: string;
            source?: string;
            title?: string;
          }[];
          plugins: {
            load_error?: string | null;
            load_status: string;
            main: string;
            name: string;
          }[];
        };

        const dispatchPlugin = info.plugins.find(
          (entry) => entry.name === 'outfitter-dev/dispatch'
        );
        expect(dispatchPlugin).toBeDefined();
        expect(dispatchPlugin?.load_status).toBe('loaded');
        expect(dispatchPlugin?.load_error ?? null).toBeNull();
        expect(dispatchPlugin?.main).toBe('dispatch');

        const dispatchActions = info.actions.filter(
          (entry) => entry.source === 'outfitter-dev/dispatch'
        );
        expect(dispatchActions).toHaveLength(7);
        for (const expected of REX_PALETTE_ACTIONS) {
          const found = dispatchActions.find(
            (entry) => entry.name === expected.rexActionName
          );
          expect(found).toBeDefined();
          expect(found?.kind).toBe('plugin');
          expect(found?.title).toBe(expected.title);
          expect(found?.description?.length).toBeGreaterThan(0);
          expect(found?.args?.length).toBeGreaterThan(0);
        }
      } finally {
        if (proc !== null) {
          try {
            proc.kill('SIGTERM');
          } catch {
            // Already stopped.
          }
          await Promise.race([proc.exited, setTimeout(3000)]);
        }
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    20_000
  );
});
