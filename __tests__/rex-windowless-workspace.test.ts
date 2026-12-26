import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';

import {
  dispatchConfigSchema,
  resolveWorkspaceSettings,
} from '../src/cli/config.js';
import { parseNewArgs } from '../src/cli/new.js';
import { planTuiCommand } from '../src/cli/tui.js';
import { ensureLocalWorkspace } from '../src/cli/workspace.js';
import {
  createRexBlockLifecycleClient,
  isAnchorNotPlaced,
} from '../src/runtime/rex-block-lifecycle.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import {
  DISPATCH_TAB_BLOCK_LABEL,
  openDispatchTab,
} from '../src/runtime/rex-dispatch-tab.js';
import {
  ensureRexWorkspace,
  findRexWorkspaceBySession,
  getOwnedRexWorkspace,
} from '../src/runtime/rex-workspace.js';
import type { RexWorkspaceClient } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { openDashboard } from '../src/tui/open-dashboard.js';

const rexExecutable = Bun.which('rex');
const server = 'unix:///tmp/rex.sock';

const scratch = () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'dispatch-windowless-'))
  );
  chmodSync(root, 0o700);
  return {
    root,
    [Symbol.dispose]: () => rmSync(root, { force: true, recursive: true }),
  };
};

/** Creates windowless sessions with fresh IDs, as Rex does. */
const fakeRex = () => {
  const sessions: { id: string; label: string }[] = [];
  let created = 0;
  const client: RexWorkspaceClient = {
    create: (label) => {
      created += 1;
      const id = `session:owned-${String(created)}`;
      sessions.push({ id, label });
      return { id, starterBlockId: null, starterWindowId: null };
    },
    instance: () => 'instance-one',
    sessions: () => sessions,
  };
  return { client, sessions };
};

describe('workspace settings', () => {
  test('default to a windowless dispatch session with an automatic tab', () => {
    expect(resolveWorkspaceSettings({})).toEqual({
      sessionLabel: 'dispatch',
      tuiTab: 'auto',
      windowless: true,
    });
    expect(
      resolveWorkspaceSettings({
        workspace: { sessionLabel: 'agents', windowless: false },
      })
    ).toEqual({ sessionLabel: 'agents', tuiTab: 'auto', windowless: false });
  });

  test('reject labels, tab modes and keys that Dispatch does not know', () => {
    for (const workspace of [
      { sessionLabel: 'Bad Label' },
      { tuiTab: 'sometimes' },
      { windowless: 'yes' },
      { windowles: true },
    ]) {
      expect(dispatchConfigSchema.safeParse({ workspace }).success).toBe(false);
    }
  });

  test('decide where a new worker opens unless a flag or preset says so', () => {
    const detached = (
      args: string[],
      windowless: boolean,
      presets: Parameters<typeof parseNewArgs>[2] = {}
    ) => {
      const parsed = parseNewArgs(
        ['codex', ...args],
        '/tmp',
        presets,
        windowless
      );
      return 'detached' in parsed ? parsed.detached : parsed;
    };
    expect(detached([], true)).toBe(true);
    expect(detached([], false)).toBe(false);
    expect(detached(['--window'], true)).toBe(false);
    expect(detached(['--detached'], false)).toBe(true);
    const presets = { tab: { detached: false } };
    expect(detached(['--preset', 'tab'], true, presets)).toBe(false);
    expect(detached(['--window', '--detached'], true)).toHaveProperty('error');
  });
});

describe('the windowless workspace record', () => {
  test('keeps a session without starter IDs and replaces it once closed', () => {
    const store = openIdentityStore(':memory:').unwrap();
    try {
      const rex = fakeRex();
      const request = { name: 'local', server };
      const first = ensureRexWorkspace(store, request, rex.client).unwrap();
      expect(first).toMatchObject({
        created: true,
        sessionId: 'session:owned-1',
        sessionLabel: 'dispatch',
        starterBlockId: null,
        starterWindowId: null,
      });
      expect(
        ensureRexWorkspace(store, request, rex.client).unwrap().created
      ).toBe(false);

      rex.sessions.pop();
      const second = ensureRexWorkspace(store, request, rex.client).unwrap();
      expect(second).toMatchObject({
        created: true,
        sessionId: 'session:owned-2',
      });
      expect(getOwnedRexWorkspace(store, first.hostId).unwrap()).toMatchObject({
        sessionId: 'session:owned-2',
      });
      expect(findRexWorkspaceBySession(store, first.sessionId)).toBeNull();
    } finally {
      store.close();
    }
  });

  test('keeps the recorded label and does not replace a live session for a new one', () => {
    const store = openIdentityStore(':memory:').unwrap();
    try {
      const rex = fakeRex();
      const request = { name: 'local', server, sessionLabel: 'agents' };
      ensureRexWorkspace(store, request, rex.client).unwrap();
      expect(
        ensureRexWorkspace(
          store,
          { name: 'local', server },
          rex.client
        ).unwrap().sessionLabel
      ).toBe('agents');
      const renamed = { ...request, sessionLabel: 'other' };
      const held = ensureRexWorkspace(store, renamed, rex.client);
      expect(held.isErr() && held.error.message).toContain(
        'already owns the Rex session "agents"'
      );
      rex.sessions.pop();
      expect(
        ensureRexWorkspace(store, renamed, rex.client).unwrap().sessionLabel
      ).toBe('other');
    } finally {
      store.close();
    }
  });

  test('does not take a user session that reused the closed label', () => {
    const store = openIdentityStore(':memory:').unwrap();
    try {
      const rex = fakeRex();
      const request = { name: 'local', server };
      ensureRexWorkspace(store, request, rex.client).unwrap();
      rex.sessions.splice(0, 1, { id: 'session:user', label: 'dispatch' });
      expect(ensureRexWorkspace(store, request, rex.client).isErr()).toBe(true);
      expect(rex.sessions).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test('carries over a record from before windowless sessions', () => {
    using dir = scratch();
    const path = join(dir.root, 'dispatch.sqlite');
    const seeded = openIdentityStore(path).unwrap();
    const host = seeded.ensureHost({ name: 'local' }).unwrap();
    seeded.close();
    const old = new Database(path);
    old.run('DROP TABLE IF EXISTS managed_rex_workspaces');
    old.run(`CREATE TABLE managed_rex_workspaces (
      host_id TEXT PRIMARY KEY REFERENCES hosts(id), server TEXT NOT NULL,
      instance_id TEXT NOT NULL, session_label TEXT NOT NULL, session_id TEXT,
      starter_block_id TEXT, starter_window_id TEXT,
      CHECK ((session_id IS NULL AND starter_block_id IS NULL AND starter_window_id IS NULL)
        OR (session_id IS NOT NULL AND starter_block_id IS NOT NULL AND starter_window_id IS NOT NULL)),
      UNIQUE(instance_id, session_label), UNIQUE(instance_id, session_id)) STRICT`);
    old.run(
      `INSERT INTO managed_rex_workspaces VALUES (?, ?, 'instance-one', 'dispatch',
        'session:old', 'block:old', 'window:old')`,
      [host.id, server]
    );
    old.close();
    const store = openIdentityStore(path).unwrap();
    try {
      expect(getOwnedRexWorkspace(store, host.id).unwrap()).toMatchObject({
        sessionId: 'session:old',
        starterBlockId: 'block:old',
      });
      const rex = fakeRex();
      expect(
        ensureRexWorkspace(
          store,
          { name: 'local', server },
          rex.client
        ).unwrap()
      ).toMatchObject({ created: true, starterBlockId: null });
    } finally {
      store.close();
    }
  });
});

test('dispatch tui runs in place outside the Dispatch session and rejects mixed flags', async () => {
  using dir = scratch();
  const env = {
    DISPATCH_CONFIG_DIR: dir.root,
    DISPATCH_NEXT_DB: join(dir.root, 'dispatch.sqlite'),
    HOME: dir.root,
    REX_SESSION: 'session:someone-else',
  };
  expect(await planTuiCommand([], env)).toEqual({ args: [], kind: 'run' });
  expect(await planTuiCommand(['--here', '--db', '/x'], env)).toEqual({
    args: ['--db', '/x'],
    kind: 'run',
  });
  for (const args of [
    ['--tab', '--here'],
    ['--tab', '--db', '/x'],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- each case is independent
    expect(await planTuiCommand(args, env)).toEqual({
      exitCode: 1,
      kind: 'done',
    });
  }
});

interface LiveBlock {
  block_id: string;
  label?: string;
  placement: string;
  window_id?: string;
}

test('dispatch new reports an invalid config instead of previewing', async () => {
  using dir = scratch();
  writeFileSync(
    join(dir.root, 'config.json'),
    JSON.stringify({ workspace: { windowles: true } }),
    { mode: 0o600 }
  );
  const run = async (...args: string[]) => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dirname, '../bin/cli.ts'),
        'new',
        ...args,
      ],
      {
        env: { ...process.env, DISPATCH_CONFIG_DIR: dir.root, HOME: dir.root },
        stderr: 'pipe',
        stdout: 'pipe',
      }
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stderr, stdout };
  };
  const results = await Promise.all([
    run('codex', '--dry-run'),
    run('codex'),
    run('--help'),
  ]);
  for (const refused of results.slice(0, 2)) {
    expect(refused).toMatchObject({ exitCode: 1, stdout: '' });
    expect(refused.stderr).toContain('Invalid Dispatch config');
  }
  expect(results[2]?.exitCode).toBe(0);
}, 20_000);

/** Starts a private Rex server with its own socket and state. */
const isolatedRex = async (executable: string) => {
  const dir = scratch();
  const socket = join(dir.root, 'rex.sock');
  const endpoint = `unix://${socket}`;
  const process = Bun.spawn(
    [
      executable,
      'server',
      'run',
      '--listen',
      endpoint,
      '--state-dir',
      join(dir.root, 'state'),
      '--restore=false',
      '--config',
      '/dev/null',
    ],
    { stderr: 'ignore', stdin: 'ignore', stdout: 'ignore' }
  );
  const deadline = Date.now() + 5000;
  while (!existsSync(socket) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- wait for the socket
    await setTimeout(25);
  }
  const identity = openIdentityStore(
    join(dir.root, 'dispatch.sqlite')
  ).unwrap();
  const invoke = createRexInvoker(endpoint);
  const call = (script: string, args: Record<string, unknown>) =>
    invoke([
      'do',
      '-e',
      `if rex.args.sid then rex.call("session.attach", { session_id = rex.args.sid }) end
       ${script}`,
      '--args',
      JSON.stringify(args),
      '--json',
    ]);
  return {
    /** Adds a worker with no window, the way a detached launch does. */
    addWorker: (sid: string): string => {
      const made = call(
        `return assert(rex.call("session.new_block", {
          session_id = rex.args.sid, flavor = "com.superlogical.terminal.shell",
          label = "worker",
          options = { command = { "/bin/cat" }, login = false, shell = "none",
            exit = { on_completion = true, quick_exit_threshold_ms = 0 } },
        }))`,
        { sid }
      ) as { block_id: string };
      return made.block_id;
    },
    blocks: (sid: string): LiveBlock[] => {
      const listed = call(
        `return rex.call("session.list_blocks", { session_id = rex.args.sid })`,
        { sid }
      ) as { blocks?: LiveBlock[] };
      return Array.isArray(listed.blocks) ? listed.blocks : [];
    },
    close: (sid: string, blockId: string) =>
      call(
        `return rex.call("block.close", { session_id = rex.args.sid, block_id = rex.args.bid })`,
        { bid: blockId, sid }
      ),
    closeSession: (sid: string) =>
      call(
        `return rex.call("session.destroy", { session_id = rex.args.sid })`,
        {
          sid,
        }
      ),
    dir: dir.root,
    endpoint,
    identity,
    windows: (sid: string): { label?: string; window_id: string }[] => {
      const view = call(
        `return rex.call("session.view", { session_id = rex.args.sid })`,
        { sid }
      ) as { windows?: { label?: string; window_id: string }[] };
      return Array.isArray(view.windows) ? view.windows : [];
    },
    [Symbol.asyncDispose]: async () => {
      identity.close();
      process.kill('SIGTERM');
      await Promise.race([process.exited, setTimeout(3000)]);
      dir[Symbol.dispose]();
    },
  };
};

describe.skipIf(rexExecutable === null)(
  'isolated radio-test integration: the windowless Dispatch session',
  () => {
    test('workers run and tear down without leaving a window', async () => {
      await using rex = await isolatedRex(rexExecutable ?? '');
      const workspace = ensureRexWorkspace(
        rex.identity,
        { name: 'local', server: rex.endpoint, sessionLabel: 'radio-test' },
        createRexWorkspaceClient(rex.endpoint, { windowless: true })
      ).unwrap();
      const { sessionId } = workspace;
      expect(workspace.starterBlockId).toBeNull();
      expect(rex.windows(sessionId)).toEqual([]);

      const workers = [rex.addWorker(sessionId), rex.addWorker(sessionId)];
      expect(rex.blocks(sessionId).map((block) => block.placement)).toEqual([
        'detached',
        'detached',
      ]);
      expect(rex.windows(sessionId)).toEqual([]);
      for (const worker of workers) {
        rex.close(sessionId, worker);
      }
      expect(rex.blocks(sessionId)).toEqual([]);
      expect(rex.windows(sessionId)).toEqual([]);
      // The empty session is still the one Dispatch owns.
      expect(
        createRexWorkspaceClient(rex.endpoint)
          .sessions()
          .map(({ id }) => id)
      ).toEqual([sessionId]);
    }, 20_000);

    test('surfacing a worker opens its own window when there is none', async () => {
      await using rex = await isolatedRex(rexExecutable ?? '');
      const { sessionId } = ensureRexWorkspace(
        rex.identity,
        { name: 'local', server: rex.endpoint, sessionLabel: 'radio-test' },
        createRexWorkspaceClient(rex.endpoint, { windowless: true })
      ).unwrap();
      const worker = rex.addWorker(sessionId);
      const client = createRexBlockLifecycleClient(rex.endpoint);
      const attach = (blockId: string, anchorBlockId?: string) =>
        client.attach({
          anchorBlockId,
          authorizedSessionId: sessionId,
          blockId,
          focus: true,
          mode: 'float',
        });
      const refused = attach(worker, 'block:gone');
      expect(refused.isErr() && isAnchorNotPlaced(refused.error)).toBe(true);

      // A minimized layer needs a window, so nothing visible opens for it.
      const minimized = client.attach({
        authorizedSessionId: sessionId,
        blockId: worker,
        layerState: 'minimized',
        mode: 'float',
      });
      expect(minimized.isErr() && minimized.error.message).toContain(
        'no window to hold a minimized layer'
      );
      expect(rex.windows(sessionId)).toEqual([]);
      expect(rex.blocks(sessionId)).toMatchObject([{ placement: 'detached' }]);

      const opened = attach(worker).unwrap();
      expect(opened).toMatchObject({ action: 'opened', blockId: worker });
      expect(rex.windows(sessionId)).toHaveLength(1);
      // Only the worker is left: the block that held the window open is gone.
      expect(rex.blocks(sessionId)).toMatchObject([
        { block_id: worker, window_id: opened.windowId },
      ]);
    }, 20_000);

    test('the dashboard opens as the tab without a window and floats with one', async () => {
      await using rex = await isolatedRex(rexExecutable ?? '');
      const { sessionId } = ensureRexWorkspace(
        rex.identity,
        { name: 'local', server: rex.endpoint, sessionLabel: 'radio-test' },
        createRexWorkspaceClient(rex.endpoint, { windowless: true })
      ).unwrap();
      const input = {
        command: ['/bin/cat'],
        dbPath: join(rex.dir, 'dispatch.sqlite'),
        server: rex.endpoint,
        sessionId,
      };
      const tab = openDashboard(input).unwrap();
      expect(tab).toMatchObject({ action: 'opened', layerId: null });
      expect(rex.windows(sessionId)).toMatchObject([
        { label: 'Dispatch', window_id: tab.windowId },
      ]);
      expect(rex.blocks(sessionId)).toMatchObject([
        { block_id: tab.blockId, label: DISPATCH_TAB_BLOCK_LABEL },
      ]);
      expect(openDashboard(input).unwrap()).toMatchObject({
        action: 'created',
        windowId: tab.windowId,
      });
      expect(openDashboard(input).unwrap().action).toBe('minimized');

      // A session Dispatch does not own keeps the plain refusal.
      const client = createRexWorkspaceClient(rex.endpoint, {
        windowless: true,
      });
      const other = client.create('radio-test-other', client.instance());
      const refused = openDashboard({
        ...input,
        sessionId: other?.id ?? 'session:missing',
      });
      expect(refused.isErr() && refused.error.message).toContain(
        'has no open window'
      );
    }, 20_000);

    test('an explicitly named server is not swapped for the recorded one', async () => {
      await using rex = await isolatedRex(rexExecutable ?? '');
      await using other = await isolatedRex(rexExecutable ?? '');
      const config = { workspace: { sessionLabel: 'radio-test' } };
      writeFileSync(join(rex.dir, 'config.json'), JSON.stringify(config), {
        mode: 0o600,
      });
      const env = { ...process.env, DISPATCH_CONFIG_DIR: rex.dir };
      const ensure = (rexServer?: string) =>
        ensureLocalWorkspace(rex.identity, {
          config,
          env,
          hostName: 'local',
          rexServer,
          tuiTab: 'never',
        });
      const first = await ensure(rex.endpoint);
      const recorded = await ensure();
      expect(recorded.unwrap()?.sessionId).toBe(first.unwrap()?.sessionId);
      const conflict = await ensure(other.endpoint);
      expect(conflict.isErr() && conflict.error.message).toContain(
        'no longer matches the live server'
      );
    }, 30_000);

    test('the labeled tab opens once, is recorded, and stays out of the way of a replacement', async () => {
      await using rex = await isolatedRex(rexExecutable ?? '');
      const config = {
        rexServer: rex.endpoint,
        workspace: { sessionLabel: 'radio-test', tuiTab: 'always' as const },
      };
      const configPath = join(rex.dir, 'config.json');
      writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
      const env = { ...process.env, DISPATCH_CONFIG_DIR: rex.dir };
      const ensure = async () => {
        const ensured = await ensureLocalWorkspace(rex.identity, {
          config,
          env,
          hostName: 'local',
        });
        const value = ensured.unwrap();
        if (value === null) {
          throw new Error('Expected a local Rex server');
        }
        return value;
      };
      const first = await ensure();
      expect(first).toMatchObject({ created: true, dispatchTab: 'opened' });
      expect(rex.windows(first.sessionId)).toMatchObject([
        { label: 'Dispatch', window_id: first.starterWindowId },
      ]);
      expect(rex.blocks(first.sessionId)).toMatchObject([
        { block_id: first.starterBlockId, label: DISPATCH_TAB_BLOCK_LABEL },
      ]);
      expect(await ensure()).toMatchObject({
        created: false,
        dispatchTab: 'existing',
      });
      expect(rex.windows(first.sessionId)).toHaveLength(1);

      const closed = getOwnedRexWorkspace(rex.identity, first.hostId).unwrap();
      // Closing the session must not wedge the next call.
      rex.closeSession(first.sessionId);
      const second = await ensure();
      expect(second).toMatchObject({ created: true, dispatchTab: 'opened' });
      expect(second.sessionId).not.toBe(first.sessionId);
      const stale = openDispatchTab(rex.identity, closed);
      expect(stale.isErr() && stale.error).toBeInstanceOf(Trails.ConflictError);
    }, 30_000);
  }
);
