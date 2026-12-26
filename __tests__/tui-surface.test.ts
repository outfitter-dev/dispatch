import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';
import type { TerminalInput, TerminalOutput } from '@ontrails/vercel-tui';

import type { RexBlockLifecycleClient } from '../src/runtime/rex-block-lifecycle.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type { DashboardSnapshotResult } from '../src/tui/data-source.js';
import { runDashboardTui } from '../src/tui/runner.js';
import type { RunDashboardTuiOptions } from '../src/tui/runner.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const createStore = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-tui-surface-'));
  directories.push(directory);
  const dbPath = join(directory, 'dispatch.sqlite');
  openIdentityStore(dbPath).unwrap().close();
  return dbPath;
};

/** A terminal held in memory: `press` types keys and `screen` has all output. */
const createTerminal = () => {
  const listeners = new Set<(chunk: Uint8Array) => void>();
  const decoder = new TextDecoder();
  let written = '';
  const input: TerminalInput = {
    isTTY: true,
    off: (_event, listener) => listeners.delete(listener),
    on: (_event, listener) => listeners.add(listener),
    pause: () => null,
    resume: () => null,
    setRawMode: () => null,
  };
  const output: TerminalOutput = {
    columns: 120,
    isTTY: true,
    rows: 40,
    write: (bytes) => {
      written += typeof bytes === 'string' ? bytes : decoder.decode(bytes);
      return true;
    },
  };
  return {
    input,
    output,
    press: (keys: string) => {
      for (const listener of listeners) {
        listener(new TextEncoder().encode(keys));
      }
    },
    screen: () => written,
  };
};

const until = async (reached: () => boolean): Promise<void> => {
  const deadline = Date.now() + 4000;
  while (!reached()) {
    if (Date.now() > deadline) {
      throw new Error('The dashboard did not get there in 4 seconds');
    }
    // oxlint-disable-next-line no-await-in-loop -- polls one condition in order
    await setTimeout(10);
  }
};

const snapshot: DashboardSnapshotResult = {
  agents: [
    {
      attention: null,
      blockId: 'block:worker',
      completionSeq: 0,
      cwd: '/tmp/workspace',
      id: 'ag-worker',
      label: 'worker',
      logs: [],
      messageTexts: [],
      origin: 'managed',
      progress: null,
      provider: 'codex',
      sessionId: 'session:dispatch',
      state: 'working',
      updatedAt: '2026-12-26T01:00:00.000Z',
      windowId: 'window:starter',
    },
  ],
  refreshedAt: '2026-12-26T02:00:00.000Z',
  warning: null,
  workspace: {
    created: false,
    hostId: 'ho_01kd0000000000000000000000',
    instanceId: 'inst:1',
    server: 'unix:///tmp/none.sock',
    sessionId: 'session:dispatch',
    sessionLabel: 'dispatch',
    starterBlockId: 'block:starter',
    starterWindowId: 'window:starter',
  },
};

const createLifecycle = (failure?: Error) => {
  const attached: string[] = [];
  const client: RexBlockLifecycleClient = {
    attach: (input) => {
      attached.push(input.blockId);
      if (failure !== undefined) {
        throw failure;
      }
      return Trails.Result.err(new Trails.InternalError('direct attach'));
    },
    detach: () => Trails.Result.err(new Trails.InternalError('unused')),
    focus: () => Trails.Result.err(new Trails.InternalError('unused')),
    surfaceClient: () => ({
      action: null,
      attempted: false,
      clientId: null,
      performedBy: null,
      retried: false,
      status: 'skipped',
    }),
  };
  return { attached, client };
};

const mount = (options: Partial<RunDashboardTuiOptions> = {}) => {
  const terminal = createTerminal();
  const lifecycle = createLifecycle();
  let closes = 0;
  let loads = 0;
  const running = runDashboardTui({
    dbPath: createStore(),
    env: {},
    input: terminal.input,
    lifecycleClient: lifecycle.client,
    loadSnapshot: () => {
      loads += 1;
      return snapshot;
    },
    onClose: () => {
      closes += 1;
    },
    output: terminal.output,
    pollIntervalMs: 100,
    ...options,
  });
  return {
    ...terminal,
    attached: lifecycle.attached,
    closes: () => closes,
    loads: () => loads,
    running,
  };
};

describe('Dashboard as the tui surface of the Dispatch topo', () => {
  test('draws, polls, and closes its store once when the operator quits', async () => {
    const dashboard = mount();
    await until(
      () => dashboard.screen().includes('worker') && dashboard.loads() > 2
    );
    expect(dashboard.closes()).toBe(0);

    dashboard.press('q');
    const ran = await dashboard.running;

    expect(ran.isOk()).toBe(true);
    expect(dashboard.closes()).toBe(1);
    expect(dashboard.screen()).toContain('7501;');
    const loads = dashboard.loads();
    await setTimeout(250);
    expect(dashboard.loads()).toBe(loads);
  });

  test('shows the update notice it was given', async () => {
    const dashboard = mount({
      updateNotice: Promise.resolve('Dispatch 9.9.9 is available'),
    });
    await until(() => dashboard.screen().includes('9.9.9'));
    dashboard.press('q');
    const ran = await dashboard.running;
    expect(ran.isOk()).toBe(true);
  });

  test('attaches a block of the owned workspace through the topo', async () => {
    const dashboard = mount();
    await until(() => dashboard.screen().includes('worker'));
    dashboard.press('\r');
    await until(() =>
      dashboard.screen().includes('The host has no verified Rex workspace')
    );
    dashboard.press('q');
    await dashboard.running;

    expect(dashboard.attached).toEqual([]);
  });

  test('attaches a block behind another server directly', async () => {
    const dashboard = mount({ server: 'unix:///tmp/other.sock' });
    await until(() => dashboard.screen().includes('worker'));
    dashboard.press('\r');
    await until(() => dashboard.attached.length > 0);
    dashboard.press('q');
    await dashboard.running;

    expect(dashboard.attached[0]).toBe('block:worker');
  });

  test('stays open and says so when Rex cannot be reached', async () => {
    const dashboard = mount({
      lifecycleClient: createLifecycle(new Error('rex is not running')).client,
      server: 'unix:///tmp/other.sock',
    });
    await until(() => dashboard.screen().includes('worker'));
    dashboard.press('\r');
    await until(() =>
      dashboard.screen().includes('Surface failed: rex is not running')
    );
    dashboard.press('q');
    const ran = await dashboard.running;

    expect(ran.isOk()).toBe(true);
  });

  test('reports a store it cannot open instead of throwing', async () => {
    const terminal = createTerminal();
    let closes = 0;
    const ran = await runDashboardTui({
      dbPath: tmpdir(),
      env: {},
      input: terminal.input,
      loadSnapshot: () => snapshot,
      onClose: () => {
        closes += 1;
      },
      output: terminal.output,
    });

    expect(ran.isErr()).toBe(true);
    expect(closes).toBe(1);
  });
});
