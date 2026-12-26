import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import * as Trails from '@ontrails/core';
import {
  formatOsc7501,
  formatOsc7577Clear,
  formatOsc7577Resume,
  sanitizeOsc7501Id,
} from '@ontrails/tui';
import { createTestApp } from 'tui';

import { registerAgent } from '../src/admin/store.js';
import type { RexBlockLifecycleClient } from '../src/runtime/rex-block-lifecycle.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { extractArtifacts } from '../src/tui/artifacts.js';
import {
  applyDashboardSnapshot,
  classifyAgentGroup,
  createInitialDashboardState,
  dashboardStateToOsc7501Children,
  markAgentSeen,
  parseDashboardKey,
  reduceDashboardAction,
} from '../src/tui/dashboard-state.js';
import type { DashboardAgentInput } from '../src/tui/dashboard-state.js';
import { projectionFromRow } from '../src/store/observations/records.js';
import {
  createDashboardDataSource,
  preferReportedStatus,
} from '../src/tui/data-source.js';
import {
  DEFAULT_DASHBOARD_LAYER_LABEL,
  toggleFloatingDashboard,
} from '../src/tui/floating-dashboard.js';
import { buildDashboardOsc7501 } from '../src/tui/osc.js';
import {
  computeDashboardLayout,
  createDashboardViewOptions,
} from '../src/tui/renderer.js';
import { createDashboardSession } from '../src/tui/session.js';

const rexExecutable = Bun.which('rex');

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 8000,
  intervalMs = 40
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await setTimeout(intervalMs);
  }
  throw new Error(`Timed out waiting after ${String(timeoutMs)}ms`);
};

const startIsolatedRexServer = async (
  executable: string,
  socketPath: string,
  stateDir: string
): Promise<{ stop: () => Promise<void> }> => {
  const endpoint = `unix://${socketPath}`;
  const proc = Bun.spawn(
    [
      executable,
      'server',
      'run',
      '--listen',
      endpoint,
      '--state-dir',
      stateDir,
      '--restore=false',
      '--config',
      '/dev/null',
    ],
    { stderr: 'ignore', stdin: 'ignore', stdout: 'ignore' }
  );
  await waitFor(() => existsSync(socketPath), 5000, 25);
  return {
    stop: async () => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // Already stopped.
      }
      await Promise.race([proc.exited, setTimeout(3000)]);
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already stopped.
      }
    },
  };
};

const sampleAgent = (
  overrides: Partial<DashboardAgentInput> &
    Pick<DashboardAgentInput, 'id' | 'label'>
): DashboardAgentInput => ({
  attention: null,
  blockId: null,
  completionSeq: 0,
  cwd: '/tmp/workspace',
  logs: [],
  messageTexts: [],
  origin: 'managed',
  progress: null,
  provider: 'codex',
  sessionId: 'session:dispatch',
  state: 'idle',
  updatedAt: '2026-12-09T01:00:00.000Z',
  windowId: 'window:starter',
  ...overrides,
});

describe('Dispatch TUI grouping and seen/unseen completion semantics', () => {
  test('groups agents in strict priority order: Needs you -> Working -> Done -> Idle', () => {
    const agents: DashboardAgentInput[] = [
      sampleAgent({
        id: 'ag-idle',
        label: 'idle-worker',
        state: 'idle',
      }),
      sampleAgent({
        completionSeq: 3,
        id: 'ag-done',
        label: 'done-worker',
        state: 'done',
      }),
      sampleAgent({
        id: 'ag-work',
        label: 'busy-worker',
        progress: 60,
        state: 'working',
      }),
      sampleAgent({
        id: 'ag-err',
        label: 'errored-worker',
        origin: 'observed',
        provider: 'claude',
        state: 'error',
      }),
      sampleAgent({
        attention: 'permission',
        id: 'ag-blocked',
        label: 'blocked-worker',
        provider: 'antigravity',
        state: 'blocked',
      }),
    ];

    const state = createInitialDashboardState({ initialAgents: agents });
    expect(state.groups.needs_you.map((agent) => agent.id)).toEqual([
      'ag-blocked',
      'ag-err',
    ]);
    expect(state.groups.working.map((agent) => agent.id)).toEqual(['ag-work']);
    expect(state.groups.done.map((agent) => agent.id)).toEqual(['ag-done']);
    expect(state.groups.idle.map((agent) => agent.id)).toEqual(['ag-idle']);
    expect(state.orderedAgents.map((agent) => agent.id)).toEqual([
      'ag-blocked',
      'ag-err',
      'ag-work',
      'ag-done',
      'ag-idle',
    ]);
  });

  test('passive reads and j/k navigation do not mark Done seen; explicit focus marks completionSeq seen', () => {
    const doneAgent = sampleAgent({
      blockId: 'block:done-1',
      completionSeq: 2,
      id: 'ag-done',
      label: 'reviewer',
      state: 'done',
    });
    const idleAgent = sampleAgent({
      id: 'ag-idle',
      label: 'standby',
      state: 'idle',
    });

    let state = createInitialDashboardState({
      initialAgents: [idleAgent, doneAgent],
    });
    expect(state.selectedAgentId).toBe('ag-done');
    expect(state.groups.done).toHaveLength(1);

    // Passive refresh and passive j/k navigation leave completionSeq unseen.
    state = applyDashboardSnapshot(state, [idleAgent, doneAgent], {
      refreshedAt: '2026-12-09T01:05:00.000Z',
    });
    ({ state } = reduceDashboardAction(state, 'down'));
    ({ state } = reduceDashboardAction(state, 'up'));
    ({ state } = reduceDashboardAction(state, 'toggle_tab'));
    expect(state.lastSeenCompletionSeq['ag-done']).toBeUndefined();
    expect(state.groups.done.map((agent) => agent.id)).toEqual(['ag-done']);

    // Explicit focus (Enter/f or markAgentSeen) records completionSeq and moves agent to Idle.
    const focused = reduceDashboardAction(state, 'surface_float');
    expect(focused.effect.type).toBe('surface_float');
    expect(focused.state.lastSeenCompletionSeq['ag-done']).toBe(2);
    expect(focused.state.groups.done).toHaveLength(0);
    expect(focused.state.groups.idle.map((agent) => agent.id)).toContain(
      'ag-done'
    );

    // A newer completion (seq 3 > 2) puts the agent back into Done.
    const nextDone = { ...doneAgent, completionSeq: 3 };
    const refreshed = applyDashboardSnapshot(focused.state, [
      idleAgent,
      nextDone,
    ]);
    expect(classifyAgentGroup(nextDone, 2)).toBe('done');
    expect(refreshed.groups.done.map((agent) => agent.id)).toEqual(['ag-done']);

    // Marking already-seen agent is a no-op.
    const seenAgain = markAgentSeen(focused.state, 'ag-done');
    expect(seenAgain).toBe(focused.state);
  });

  test('parses keyboard shortcuts cleanly', () => {
    expect(parseDashboardKey('j')).toBe('down');
    expect(parseDashboardKey('\u001B[B')).toBe('down');
    expect(parseDashboardKey('k')).toBe('up');
    expect(parseDashboardKey('\u001B[A')).toBe('up');
    expect(parseDashboardKey('\r')).toBe('surface_float');
    expect(parseDashboardKey('f')).toBe('surface_float');
    expect(parseDashboardKey('s')).toBe('surface_split');
    expect(parseDashboardKey('\t')).toBe('toggle_tab');
    expect(parseDashboardKey('r')).toBe('refresh');
    expect(parseDashboardKey('q')).toBe('quit');
    expect(parseDashboardKey('\u0003')).toBe('quit');
    expect(parseDashboardKey('x')).toBeNull();
  });
});

describe('Artifact extraction', () => {
  test('extracts deduplicated PRs, Linear issues, Outpost threads, and file paths without URL leakage', () => {
    const texts = [
      'Opened https://github.com/outfitter-dev/dispatch-next/pull/28 for DIS-149 and https://linear.app/outfitter/issue/POST-54/tui-support.',
      'Re-checked #28, outfitter-dev/dispatch-next#29, #31, DIS-149, TRL-7, and UTF-8 / SHA-256 / OSC-7501.',
      'See thread https://app.outpost.ac/threads/thr_alpha42 and outpost:thread/thr_beta99 (plus duplicate thr_alpha42).',
      'Edited src/tui/artifacts.ts:42, __tests__/tui-dashboard.test.ts#L10-L20, /tmp/local-report.json, and src/tui/artifacts.ts again.',
    ];

    const artifacts = extractArtifacts(texts);
    expect(artifacts).toEqual([
      {
        kind: 'pr',
        label: 'outfitter-dev/dispatch-next#28',
        reference: 'outfitter-dev/dispatch-next#28',
        url: 'https://github.com/outfitter-dev/dispatch-next/pull/28',
      },
      {
        kind: 'linear',
        label: 'POST-54',
        reference: 'POST-54',
        url: 'https://linear.app/outfitter/issue/POST-54/tui-support',
      },
      {
        kind: 'outpost',
        label: 'outpost:thr_alpha42',
        reference: 'outpost:thr_alpha42',
        url: 'https://app.outpost.ac/threads/thr_alpha42',
      },
      {
        kind: 'linear',
        label: 'DIS-149',
        reference: 'DIS-149',
        url: null,
      },
      {
        kind: 'pr',
        label: 'outfitter-dev/dispatch-next#29',
        reference: 'outfitter-dev/dispatch-next#29',
        url: null,
      },
      {
        kind: 'pr',
        label: '#31',
        reference: '#31',
        url: null,
      },
      {
        kind: 'linear',
        label: 'TRL-7',
        reference: 'TRL-7',
        url: null,
      },
      {
        kind: 'outpost',
        label: 'outpost:thr_beta99',
        reference: 'outpost:thr_beta99',
        url: null,
      },
      {
        kind: 'file',
        label: 'src/tui/artifacts.ts:42',
        reference: 'src/tui/artifacts.ts',
        url: null,
      },
      {
        kind: 'file',
        label: '__tests__/tui-dashboard.test.ts#L10-L20',
        reference: '__tests__/tui-dashboard.test.ts',
        url: null,
      },
      {
        kind: 'file',
        label: '/tmp/local-report.json',
        reference: '/tmp/local-report.json',
        url: null,
      },
    ]);

    // Enforces explicit upper bound.
    expect(extractArtifacts(texts, { limit: 3 })).toHaveLength(3);
  });
});

describe('Hierarchical OSC 7501 and signed OSC 7577 sequences', () => {
  test('emits root app=dispatch plus hierarchical child records and clears departed children', () => {
    expect(sanitizeOsc7501Id('conv:abc/child 1')).toBe('conv-abc/child-1');

    const blockedAndWorking = buildDashboardOsc7501(
      [
        {
          attention: 'permission',
          id: 'agent-blocked',
          label: 'Claude Review',
          msg: 'Approve git push?',
          state: 'blocked',
        },
        {
          attention: null,
          id: 'agent-working',
          label: 'Codex Build',
          progress: 55,
          state: 'working',
        },
      ],
      new Set(['agent-old']),
      { rootMessage: 'needs=1 working=1' }
    );

    // Root stays working while sibling child highlights blocked/permission.
    expect(blockedAndWorking.rootState).toBe('working');
    expect(blockedAndWorking.sequences[0]).toContain(
      '\u001B]7501;state=working:app=dispatch:msg='
    );
    expect(blockedAndWorking.sequences[1]).toContain(
      '\u001B]7501;id=agent-blocked:state=blocked:kind=permission:'
    );
    expect(blockedAndWorking.sequences[2]).toContain(
      '\u001B]7501;id=agent-working:state=working:progress=55:'
    );
    expect(blockedAndWorking.sequences[3]).toBe(
      '\u001B]7501;id=agent-old:state=clear\u001B\\'
    );

    // Strips control characters from base64-encoded msg/title.
    const sanitized = formatOsc7501({
      app: 'dispatch',
      message: 'line1\nline2\t\u0007ok',
      state: 'idle',
    });
    const encodedMsg = sanitized.match(/msg=([A-Za-z0-9+/=]+)/)?.[1] ?? '';
    expect(Buffer.from(encodedMsg, 'base64').toString('utf-8')).toBe(
      'line1 line2 ok'
    );
  });

  test('signs OSC 7577 matching the official Rex test vectors and safely omits when OSC7577_TOKEN is absent', () => {
    // Official Rex OSC 7577 test vector #1 (nvim).
    const nvim = formatOsc7577Resume({
      argv: ['nvim', '-S', '/home/user/.local/state/nvim/sessions/8f2c1d.vim'],
      pid: 74_877,
      timeSeconds: 1_795_543_200,
      token: 'dummy-token-replace-me',
    });
    expect(nvim).toEqual({
      emitted: true,
      reason: 'signed',
      sequence:
        '\u001B]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\u001B\\',
    });

    // Official Rex OSC 7577 test vector #2 (lazygit with cwd).
    const lazygit = formatOsc7577Resume({
      argv: ['lazygit'],
      cwd: '/home/user/src/project',
      pid: 74_877,
      timeSeconds: 1_795_543_200,
      token: 'dummy-token-replace-me',
    });
    expect(lazygit.sequence).toBe(
      '\u001B]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\u001B\\'
    );

    // Official Rex OSC 7577 test vector #3 (clear).
    const cleared = formatOsc7577Clear({
      pid: 74_877,
      timeSeconds: 1_795_543_200,
      token: 'dummy-token-replace-me',
    });
    expect(cleared.sequence).toBe(
      '\u001B]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\u001B\\'
    );

    // Safely omitted when OSC7577_TOKEN is absent, and never logs token value.
    const missing = formatOsc7577Resume({
      argv: ['/opt/homebrew/bin/bun', '/repo/bin/tui.ts'],
      pid: 1234,
    });
    expect(missing).toEqual({
      emitted: false,
      reason: 'missing_token',
      sequence: null,
    });

    // Rejects relative executable path per OSC 7577 spec without leaking token.
    const secretToken = 'super-secret-osc7577-token-do-not-leak';
    const relativeExec = formatOsc7577Resume({
      argv: ['./bin/tui.ts'],
      pid: 1234,
      token: secretToken,
    });
    expect(relativeExec).toEqual({
      emitted: false,
      reason: 'invalid_argv',
      sequence: null,
    });
    expect(JSON.stringify(relativeExec)).not.toContain(secretToken);
    expect(JSON.stringify(nvim)).not.toContain('dummy-token-replace-me');
  });
});

describe('Vercel tui SDK dashboard view and keyboard/layout behavior', () => {
  test('renders grouped roster, logs/artifacts tabs, responsive layouts, and surfaces via lifecycle client', () => {
    expect(computeDashboardLayout(120)).toEqual({
      singlePane: false,
      size: 'wide',
    });
    expect(computeDashboardLayout(84)).toEqual({
      singlePane: false,
      size: 'medium',
    });
    expect(computeDashboardLayout(60)).toEqual({
      singlePane: true,
      size: 'compact',
    });

    const attachCalls: { blockId: string; mode?: string }[] = [];
    const mockLifecycle: RexBlockLifecycleClient = {
      attach: (input) => {
        attachCalls.push({ blockId: input.blockId, mode: input.mode });
        return Trails.Result.ok({
          action: input.mode === 'split' ? 'split' : 'floated',
          blockId: input.blockId,
          layerId: input.mode === 'split' ? null : 'layer:float-1',
          layerState: input.mode === 'split' ? null : 'normal',
          sessionId: 'session:dispatch',
          windowId: 'window:starter',
        });
      },
      detach: () =>
        Trails.Result.err(new Trails.InternalError('unused in test')),
      focus: () =>
        Trails.Result.err(new Trails.InternalError('unused in test')),
      surfaceClient: () => ({
        action: null,
        attempted: false,
        clientId: null,
        performedBy: null,
        retried: false,
        status: 'skipped',
      }),
    };

    const oscChunks: string[] = [];
    let quitCalled = false;

    const agents: DashboardAgentInput[] = [
      sampleAgent({
        attention: 'permission',
        blockId: 'block:ag-blocked',
        id: 'conv-blocked',
        label: 'claude-blocked',
        logs: [
          {
            kind: 'event',
            summary: 'Permission requested for DIS-149 in src/tui/runner.ts',
            timestamp: '2026-12-09T01:10:00.000Z',
          },
        ],
        messageTexts: [
          'Review https://github.com/outfitter-dev/dispatch-next/pull/42 and outpost:thr_demo1',
        ],
        provider: 'claude',
        state: 'blocked',
      }),
      sampleAgent({
        blockId: 'block:ag-work',
        id: 'conv-work',
        label: 'codex-build',
        progress: 75,
        provider: 'codex',
        state: 'working',
      }),
      sampleAgent({
        blockId: 'block:ag-done',
        completionSeq: 5,
        id: 'conv-done',
        label: 'agy-done',
        provider: 'antigravity',
        state: 'done',
      }),
    ];

    const session = createDashboardSession({
      env: { OSC7577_TOKEN: 'test-secret-token-7577' },
      lifecycleClient: mockLifecycle,
      loadSnapshot: () => ({
        agents,
        refreshedAt: '2026-12-09T01:12:00.000Z',
        warning: null,
        workspace: null,
      }),
      oscOutput: {
        write: (chunk) => {
          oscChunks.push(chunk);
        },
      },
      pid: 4242,
      resumeArgv: ['/opt/homebrew/bin/bun', '/repo/bin/tui.ts'],
      server: 'unix:///tmp/rex.sock',
    });

    session.emitStartupOsc();
    session.refresh();

    const viewOptions = createDashboardViewOptions({
      ...session.callbacks,
      onQuit: () => {
        quitCalled = true;
      },
    });
    const app = createTestApp({
      ...viewOptions,
      columns: 112,
      rows: 26,
    });
    app.settle();

    const initialScreen = app.screen().join('\n');
    expect(initialScreen).toContain('Dispatch Overview');

    session.notify('Updates available: rex 1.0.0 → 1.0.1.');
    expect(session.state().statusMessage).toContain('Updates available: rex');
    session.notify('Later notice');
    expect(session.state().statusMessage).toContain('Updates available: rex');
    expect(initialScreen).toContain('Needs you (1)');
    expect(initialScreen).toContain('Working (1)');
    expect(initialScreen).toContain('Done (1)');
    expect(initialScreen).toContain('claude-blocked');
    expect(initialScreen).toContain('[BLOCKED:permission]');
    expect(initialScreen).toContain('Permission requested for DIS-149');

    // Switch detail pane to Artifacts with Tab (passive).
    app.press('tab');
    app.settle();
    const artifactsScreen = app.screen().join('\n');
    expect(artifactsScreen).toContain('[PR] outfitter-dev/dispatch-next#42');
    expect(artifactsScreen).toContain('[LINEAR] DIS-149');
    expect(artifactsScreen).toContain('[OUTPOST] outpost:thr_demo1');
    expect(artifactsScreen).toContain('[FILE] src/tui/runner.ts');

    // Navigate down twice with `j` onto the unseen Done agent (still unseen!).
    app.press('j');
    app.press('j');
    app.settle();
    expect(session.state().selectedAgentId).toBe('conv-done');
    expect(session.state().groups.done.map((agent) => agent.id)).toEqual([
      'conv-done',
    ]);

    // Press `f` to float-surface the Done agent -> marks completionSeq seen and moves it to Idle!
    app.press('f');
    app.settle();
    expect(attachCalls).toEqual([{ blockId: 'block:ag-done', mode: 'float' }]);
    expect(session.state().groups.done).toHaveLength(0);
    expect(session.state().groups.idle.map((agent) => agent.id)).toEqual([
      'conv-done',
    ]);
    expect(app.screen().join('\n')).toContain('floated agy-done');

    // Press `s` to split-surface the currently selected agent.
    app.press('s');
    app.settle();
    expect(attachCalls[1]).toEqual({
      blockId: 'block:ag-done',
      mode: 'split',
    });

    // Compact layout switches cleanly between list and detail via `d` and `Esc`.
    app.resize(60, 22);
    app.settle();
    expect(app.screen().join('\n')).toContain('Agents (3)');
    app.press('d');
    app.settle();
    expect(app.screen().join('\n')).toContain('agy-done');
    app.press('escape');
    app.settle();
    expect(app.screen().join('\n')).toContain('Agents (3)');

    // Quit triggers callback cleanly.
    app.press('q');
    expect(quitCalled).toBe(true);

    // Verify OSC 7577 startup + hierarchical OSC 7501 sequences were emitted without leaking the token.
    const emittedAll = oscChunks.join('');
    expect(emittedAll).toContain('\u001B]7577;pid=4242:');
    expect(emittedAll).not.toContain('test-secret-token-7577');
    expect(emittedAll).toContain('\u001B]7501;state=working:app=dispatch');
    expect(emittedAll).toContain(
      '\u001B]7501;id=conv-blocked:state=blocked:kind=permission'
    );
    expect(dashboardStateToOsc7501Children(session.state())).toHaveLength(3);
  });
});

describe('Floating Dashboard helper', () => {
  test('validates inputs and toggles created -> minimized -> shown', () => {
    expect(
      toggleFloatingDashboard({
        server: 'unix:///tmp/rex.sock',
        sessionId: 'bad-session',
      }).isErr()
    ).toBe(true);

    let step = 0;
    const invoke = () => {
      step += 1;
      if (step === 1) {
        return {
          action: 'created',
          block_id: 'block:dash-1',
          layer_id: 'layer:dash-1',
          layer_state: 'normal',
          session_id: 'session:any-1',
          window_id: 'window:win-1',
        };
      }
      if (step === 2) {
        return {
          action: 'minimized',
          block_id: 'block:dash-1',
          layer_id: 'layer:dash-1',
          layer_state: 'minimized',
          session_id: 'session:any-1',
          window_id: 'window:win-1',
        };
      }
      return {
        action: 'shown',
        block_id: 'block:dash-1',
        layer_id: 'layer:dash-1',
        layer_state: 'normal',
        session_id: 'session:any-1',
        window_id: 'window:win-1',
      };
    };

    const first = toggleFloatingDashboard(
      { server: 'unix:///tmp/rex.sock', sessionId: 'session:any-1' },
      { invoke }
    ).unwrap();
    const second = toggleFloatingDashboard(
      { server: 'unix:///tmp/rex.sock', sessionId: 'session:any-1' },
      { invoke }
    ).unwrap();
    const third = toggleFloatingDashboard(
      { server: 'unix:///tmp/rex.sock', sessionId: 'session:any-1' },
      { invoke }
    ).unwrap();

    expect(first).toMatchObject({ action: 'created', layerState: 'normal' });
    expect(second).toMatchObject({
      action: 'minimized',
      layerState: 'minimized',
    });
    expect(third).toMatchObject({ action: 'shown', layerState: 'normal' });
  });

  test.skipIf(rexExecutable === null)(
    'isolated radio-test acceptance: starter TUI emits hierarchical OSC 7501 and floating Dashboard toggles cleanly',
    async () => {
      if (rexExecutable === null) {
        return;
      }
      const tempDir = realpathSync(
        mkdtempSync(join(tmpdir(), 'dispatch-rex-tui-'))
      );
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'state');
      const dbPath = join(tempDir, 'dispatch.db');
      mkdirSync(stateDir, { recursive: true });
      const endpoint = `unix://${socketPath}`;
      const server = await startIsolatedRexServer(
        rexExecutable,
        socketPath,
        stateDir
      );
      const identity = openIdentityStore(dbPath).unwrap();

      try {
        // Seed real Dispatch SQLite state with a blocked agent + working agent + inbox message.
        const host = identity.ensureHost({ name: 'local' }).unwrap();
        const blockedAgent = registerAgent(identity, {
          hostId: host.id,
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
          profileKey: 'default',
          provider: 'claude',
        }).unwrap();
        const workingAgent = registerAgent(identity, {
          hostId: host.id,
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad802',
          profileKey: 'default',
          provider: 'codex',
        }).unwrap();

        const nowIso = new Date().toISOString();
        const observations = new ObservationStore(identity);
        observations
          .recordNativeObservation({
            envelope: {
              captured_at: nowIso,
              hook_event_name: 'Notification',
              notification_type: 'permission_prompt',
              schema_version: 1,
              session_id: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
              source: 'claude',
            },
            nativeKey: {
              hostId: host.id,
              nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
              profileKey: 'default',
              provider: 'claude',
            },
          })
          .unwrap();
        observations
          .recordNativeObservation({
            envelope: {
              captured_at: nowIso,
              hook_event_name: 'PreToolUse',
              schema_version: 1,
              session_id: '018f1f04-95d1-7b31-b90f-fdfb913ad802',
              source: 'codex',
            },
            nativeKey: {
              hostId: host.id,
              nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad802',
              profileKey: 'default',
              provider: 'codex',
            },
          })
          .unwrap();

        const inbox = createInboxStore(identity).unwrap();
        inbox
          .send({
            body: 'Check DIS-149 and https://github.com/outfitter-dev/dispatch-next/pull/28',
            hostId: host.id,
            idempotencyKey: 'tui-acceptance-msg-1',
            recipientReference: blockedAgent.canonicalConversationId,
            senderActorId: workingAgent.canonicalConversationId,
          })
          .unwrap();

        const tuiBin = fileURLToPath(new URL('../bin/tui.ts', import.meta.url));
        const starterCommand = [
          process.execPath,
          tuiBin,
          '--server',
          endpoint,
          '--db',
          dbPath,
          '--poll-ms',
          '500',
        ];

        // 1. Launch the live Dispatch TUI as the starter pane of an isolated `radio-test` workspace.
        const workspace = ensureRexWorkspace(
          identity,
          {
            name: 'local',
            server: endpoint,
            sessionLabel: 'radio-test',
          },
          createRexWorkspaceClient(endpoint, { starterCommand })
        ).unwrap();

        const invoke = createRexInvoker(endpoint);
        const readStarterProgramStatus = () =>
          invoke([
            'do',
            '-e',
            `
            rex.call("session.attach", { session_id = rex.args.sid })
            return rex.call("com.superlogical.terminal.program_status", {
              session_id = rex.args.sid,
              block_id = rex.args.bid,
              args = {},
            })
            `,
            '--args',
            JSON.stringify({
              bid: workspace.starterBlockId,
              sid: workspace.sessionId,
            }),
            '--json',
          ]) as {
            records?: {
              app?: string;
              id?: string;
              kind?: string;
              state?: string;
            }[];
          };

        // 2. Verify Rex recorded the root app=dispatch status AND hierarchical blocked/working children!
        let records: {
          app?: string;
          id?: string;
          kind?: string;
          state?: string;
        }[] = [];
        await waitFor(
          () => {
            const res = readStarterProgramStatus();
            records = Array.isArray(res.records) ? res.records : [];
            const hasRoot = records.some(
              (record) =>
                !record.id &&
                record.app === 'dispatch' &&
                record.state === 'working'
            );
            const hasBlockedChild = records.some(
              (record) =>
                record.id !== undefined &&
                record.id.length > 0 &&
                record.state === 'blocked' &&
                record.kind === 'permission'
            );
            const hasWorkingChild = records.some(
              (record) =>
                record.id !== undefined &&
                record.id.length > 0 &&
                record.state === 'working'
            );
            return hasRoot && hasBlockedChild && hasWorkingChild;
          },
          10_000,
          100
        );

        expect(
          records.some((record) => !record.id && record.app === 'dispatch')
        ).toBe(true);
        expect(
          records.some(
            (record) =>
              Boolean(record.id) &&
              record.state === 'blocked' &&
              record.kind === 'permission'
          )
        ).toBe(true);
        expect(
          records.some(
            (record) => Boolean(record.id) && record.state === 'working'
          )
        ).toBe(true);

        // 3. Toggle a floating Dispatch Dashboard layer from a separate isolated session (`radio-test-other`).
        const otherSession = invoke([
          'do',
          '-e',
          `return rex.call("session.create", {
            label = "radio-test-other",
            initial_windows = {{ layout = { block = {
              flavor = "com.superlogical.terminal.shell",
              options = { command = { "/usr/bin/true" }, shell = "none", exit = { on_completion = false } },
            }}}},
          })`,
          '--json',
        ]) as { session_id: string };

        const createdLayer = toggleFloatingDashboard({
          command: starterCommand,
          expectedInstanceId: workspace.instanceId,
          label: DEFAULT_DASHBOARD_LAYER_LABEL,
          server: endpoint,
          sessionId: otherSession.session_id,
        }).unwrap();
        expect(createdLayer).toMatchObject({
          action: 'created',
          layerState: 'normal',
          sessionId: otherSession.session_id,
        });

        const minimizedLayer = toggleFloatingDashboard({
          command: starterCommand,
          expectedInstanceId: workspace.instanceId,
          label: DEFAULT_DASHBOARD_LAYER_LABEL,
          server: endpoint,
          sessionId: otherSession.session_id,
        }).unwrap();
        expect(minimizedLayer).toMatchObject({
          action: 'minimized',
          blockId: createdLayer.blockId,
          layerId: createdLayer.layerId,
          layerState: 'minimized',
          sessionId: otherSession.session_id,
        });

        const shownLayer = toggleFloatingDashboard({
          command: starterCommand,
          expectedInstanceId: workspace.instanceId,
          label: DEFAULT_DASHBOARD_LAYER_LABEL,
          server: endpoint,
          sessionId: otherSession.session_id,
        }).unwrap();
        expect(shownLayer).toMatchObject({
          action: 'shown',
          blockId: createdLayer.blockId,
          layerId: createdLayer.layerId,
          layerState: 'normal',
          sessionId: otherSession.session_id,
        });
      } finally {
        identity.close();
        await server.stop();
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    25_000
  );
});

describe('Dashboard review regressions (DIS-149)', () => {
  test('reads latest events beyond page 1, respects host scoping & recency beyond 64 agents, ignores informational/superseded notices, and uses canonical completionSeq', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-tui-reg-'));
    const dbPath = join(tempDir, 'dispatch.db');
    const identity = openIdentityStore(dbPath).unwrap();
    try {
      const observations = new ObservationStore(identity);
      const hostA = identity.ensureHost({ name: 'host-a' }).unwrap();
      const hostB = identity.ensureHost({ name: 'host-b' }).unwrap();

      // Create 66 older idle agents in host A and 1 agent in host B.
      for (let index = 0; index < 66; index += 1) {
        registerAgent(identity, {
          hostId: hostA.id,
          nativeSessionId: `018f1f04-95d1-7b31-b90f-${String(index).padStart(12, '0')}`,
          profileKey: 'default',
          provider: 'claude',
        }).unwrap();
      }
      const foreignSessionId = '018f1f04-95d1-7b31-b90f-000000009001';
      const foreignAgent = registerAgent(identity, {
        hostId: hostB.id,
        nativeSessionId: foreignSessionId,
        profileKey: 'default',
        provider: 'claude',
      }).unwrap();
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: new Date().toISOString(),
            hook_event_name: 'PreToolUse',
            schema_version: 1,
            session_id: foreignSessionId,
            source: 'claude',
            tool_name: 'Bash',
          },
          nativeKey: {
            hostId: hostB.id,
            nativeConversationId: foreignSessionId,
            profileKey: 'default',
            provider: 'claude',
          },
        })
        .unwrap();

      // Register agent #67 in host A with >30 events, an informational notice,
      // a superseded permission notice, and a seen completion followed by duplicate Stop.
      const latestSessionId = '018f1f04-95d1-7b31-b90f-000000000067';
      const latestAgent = registerAgent(identity, {
        hostId: hostA.id,
        nativeSessionId: latestSessionId,
        profileKey: 'default',
        provider: 'claude',
      }).unwrap();
      const latestNativeKey = {
        hostId: hostA.id,
        nativeConversationId: latestSessionId,
        profileKey: 'default',
        provider: 'claude' as const,
      };

      const nowMs = Date.now();
      for (let i = 0; i < 35; i += 1) {
        observations
          .recordNativeObservation({
            envelope: {
              captured_at: new Date(nowMs - (40 - i) * 1000).toISOString(),
              hook_event_name: 'PreToolUse',
              schema_version: 1,
              session_id: latestSessionId,
              source: 'claude',
              tool_name: `Tool${String(i)}`,
            },
            nativeKey: latestNativeKey,
          })
          .unwrap();
      }
      // Superseded permission notice followed by newer PreToolUse + informational notice.
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: new Date(nowMs - 4000).toISOString(),
            hook_event_name: 'Notification',
            message: 'Old permission prompt',
            notification_type: 'permission_prompt',
            schema_version: 1,
            session_id: latestSessionId,
            source: 'claude',
          },
          nativeKey: latestNativeKey,
        })
        .unwrap();
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: new Date(nowMs - 3000).toISOString(),
            hook_event_name: 'PreToolUse',
            schema_version: 1,
            session_id: latestSessionId,
            source: 'claude',
            tool_name: 'LatestTool35',
          },
          nativeKey: latestNativeKey,
        })
        .unwrap();
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: new Date(nowMs - 2000).toISOString(),
            hook_event_name: 'Notification',
            message: 'Informational notice',
            notification_type: 'agent_completed',
            schema_version: 1,
            session_id: latestSessionId,
            source: 'claude',
          },
          nativeKey: latestNativeKey,
        })
        .unwrap();

      const dataSource = createDashboardDataSource({
        dbPath,
        hostId: hostA.id,
        maxAgents: 64,
        maxLogsPerAgent: 10,
      });
      try {
        const snap1 = dataSource.loadSnapshot();
        // Host B agent is excluded when hostId=hostA.
        expect(
          snap1.agents.some(
            (agent) => agent.id === foreignAgent.canonicalConversationId
          )
        ).toBe(false);
        // Active agent #67 appears despite >64 older agents.
        const found = snap1.agents.find(
          (agent) => agent.id === latestAgent.canonicalConversationId
        );
        expect(found).toBeDefined();
        // Informational notice & superseded permission prompt do NOT show blocked.
        expect(found?.state).toBe('working');
        expect(found?.attention).toBeNull();
        // Latest events (Tool35 / LatestTool35) appear in logs, not stuck on Tool0..Tool9.
        expect(
          found?.logs.some((entry) => entry.summary.includes('LatestTool35'))
        ).toBe(true);
        expect(
          found?.logs.some((entry) => entry.summary.includes('Tool0)'))
        ).toBe(false);

        // Now complete turn, mark seen via ObservationStore, and fire duplicate Stop.
        observations
          .recordNativeObservation({
            envelope: {
              captured_at: new Date(nowMs - 1000).toISOString(),
              hook_event_name: 'Stop',
              schema_version: 1,
              session_id: latestSessionId,
              source: 'claude',
            },
            nativeKey: latestNativeKey,
          })
          .unwrap();
        observations
          .markConversationSeen(latestAgent.canonicalConversationId)
          .unwrap();
        observations
          .recordNativeObservation({
            envelope: {
              captured_at: new Date(nowMs - 500).toISOString(),
              hook_event_name: 'Stop',
              schema_version: 1,
              session_id: latestSessionId,
              source: 'claude',
            },
            nativeKey: latestNativeKey,
          })
          .unwrap();

        const snap2 = dataSource.loadSnapshot();
        const afterDupStop = snap2.agents.find(
          (agent) => agent.id === latestAgent.canonicalConversationId
        );
        expect(afterDupStop?.completionSeq).toBe(1);
        expect(afterDupStop?.persistedSeenCompletionSeq).toBe(1);
        const state = createInitialDashboardState({
          initialAgents: snap2.agents,
        });
        expect(state.groups.done.map((agent) => agent.id)).not.toContain(
          latestAgent.canonicalConversationId
        );
      } finally {
        dataSource.close();
      }
    } finally {
      identity.close();
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  test('surfaceAgent preserves Done on missing block, error, or minimize and uses workspace starter for cross-session split', () => {
    const attachCalls: unknown[] = [];
    let attachOutcome: 'error' | 'floated' | 'minimized' | 'split' = 'error';
    const focusedIds: string[] = [];

    const mockLifecycle: RexBlockLifecycleClient = {
      attach: (input) => {
        attachCalls.push(input);
        if (attachOutcome === 'error') {
          return Trails.Result.err(new Trails.InternalError('attach boom'));
        }
        let layerState: 'minimized' | 'normal' | null = null;
        if (attachOutcome === 'minimized') {
          layerState = 'minimized';
        } else if (attachOutcome === 'floated') {
          layerState = 'normal';
        }
        return Trails.Result.ok({
          action: attachOutcome,
          blockId: input.blockId,
          layerId: attachOutcome === 'split' ? null : 'layer:1',
          layerState,
          sessionId: input.authorizedSessionId ?? 'session:dispatch',
          windowId: 'window:1',
        });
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

    const doneNoBlock = sampleAgent({
      blockId: null,
      completionSeq: 2,
      id: 'ag-noblock',
      label: 'no-block',
      state: 'done',
    });
    const doneWithBlock = sampleAgent({
      blockId: 'block:worker-2',
      completionSeq: 3,
      id: 'ag-block',
      label: 'with-block',
      sessionId: 'session:dispatch',
      state: 'done',
    });

    const session = createDashboardSession({
      env: {
        REX_BLOCK: 'block:other-dashboard',
        REX_SESSION: 'session:personal-other',
      },
      lifecycleClient: mockLifecycle,
      loadSnapshot: () => ({
        agents: [doneNoBlock, doneWithBlock],
        refreshedAt: '2026-12-09T02:00:00.000Z',
        warning: null,
        workspace: {
          created: false,
          hostId: 'ho_01',
          instanceId: 'inst:1',
          server: 'unix:///tmp/rex.sock',
          sessionId: 'session:dispatch',
          sessionLabel: 'dispatch',
          starterBlockId: 'block:starter',
          starterWindowId: 'window:starter',
        },
      }),
      onAgentFocused: (id) => {
        focusedIds.push(id);
      },
      oscOutput: { write: () => true },
    });

    session.refresh();

    // 1. Missing block does NOT clear Done.
    session.surfaceAgent('float', 'ag-noblock');
    expect(session.state().lastSeenCompletionSeq['ag-noblock']).toBeUndefined();
    expect(session.state().groups.done.map((a) => a.id)).toContain(
      'ag-noblock'
    );

    // 2. Attach failure does NOT clear Done.
    attachOutcome = 'error';
    session.surfaceAgent('float', 'ag-block');
    expect(session.state().lastSeenCompletionSeq['ag-block']).toBeUndefined();
    expect(focusedIds).toEqual([]);

    // 3. Minimize does NOT clear Done.
    attachOutcome = 'minimized';
    session.surfaceAgent('float', 'ag-block');
    expect(session.state().lastSeenCompletionSeq['ag-block']).toBeUndefined();
    expect(focusedIds).toEqual([]);

    // 4. Cross-session split ignores REX_BLOCK from personal session and uses starterBlockId,
    //    and clears Done on success.
    attachOutcome = 'split';
    session.surfaceAgent('split', 'ag-block');
    expect(attachCalls.at(-1)).toMatchObject({
      anchorBlockId: 'block:starter',
      authorizedSessionId: 'session:dispatch',
      blockId: 'block:worker-2',
      mode: 'split',
    });
    expect(session.state().lastSeenCompletionSeq['ag-block']).toBe(3);
    expect(focusedIds).toEqual(['ag-block']);
  });

  test('surfaceAgent tries its own pane, then the starter, then lets Rex choose', () => {
    const anchors: (string | undefined)[] = [];
    let failure: Trails.TrailsError = new Trails.ConflictError(
      'Cannot place block:worker: anchor block is missing or not placed in a window'
    );
    const agent = sampleAgent({
      blockId: 'block:worker',
      id: 'ag-anchors',
      label: 'anchors',
      sessionId: 'session:dispatch',
      state: 'done',
    });
    const session = createDashboardSession({
      env: { REX_BLOCK: 'block:pane', REX_SESSION: 'session:dispatch' },
      lifecycleClient: {
        attach: (input) => {
          anchors.push(input.anchorBlockId);
          return input.anchorBlockId === undefined
            ? Trails.Result.ok({
                action: 'opened',
                blockId: input.blockId,
                layerId: null,
                layerState: null,
                sessionId: 'session:dispatch',
                windowId: 'window:new',
              })
            : Trails.Result.err(failure);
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
      },
      loadSnapshot: () => ({
        agents: [agent],
        refreshedAt: '2026-12-26T02:00:00.000Z',
        warning: null,
        workspace: {
          created: false,
          hostId: 'ho_01',
          instanceId: 'inst:1',
          server: 'unix:///tmp/rex.sock',
          sessionId: 'session:dispatch',
          sessionLabel: 'dispatch',
          starterBlockId: 'block:starter',
          starterWindowId: 'window:starter',
        },
      }),
      oscOutput: { write: () => true },
    });
    session.refresh();
    session.surfaceAgent('float', 'ag-anchors');
    expect(anchors).toEqual(['block:pane', 'block:starter', undefined]);

    // Any other failure is reported, not retried somewhere else.
    anchors.length = 0;
    failure = new Trails.InternalError('attach boom');
    session.surfaceAgent('float', 'ag-anchors');
    expect(anchors).toEqual(['block:pane']);
  });

  test('compact details focus detail-scroll so k/Up scroll older entries and Esc returns to roster', () => {
    const manyLogs = Array.from({ length: 40 }, (_, index) => ({
      kind: 'event' as const,
      summary: `log-entry-${String(index).padStart(2, '0')}`,
      timestamp: `2026-12-09T01:${String(index).padStart(2, '0')}:00.000Z`,
    }));
    const agent = sampleAgent({
      id: 'ag-scroll',
      label: 'scroller',
      logs: manyLogs,
      state: 'working',
    });
    const session = createDashboardSession({
      loadSnapshot: () => ({
        agents: [agent],
        refreshedAt: '2026-12-09T02:00:00.000Z',
        warning: null,
        workspace: null,
      }),
      oscOutput: { write: () => true },
    });
    session.refresh();

    const app = createTestApp({
      ...createDashboardViewOptions(session.callbacks),
      columns: 60,
      rows: 16,
    });
    app.settle();
    // Drill into compact details with 'd'.
    app.press('d');
    app.settle();
    const initialScreen = app.screen().join('\n');
    expect(initialScreen).toContain('log-entry-39');
    expect(initialScreen).not.toContain('log-entry-00');

    // Press Up arrow and 'k' to scroll up and 'g' to jump to the top entry.
    app.press('up');
    for (let step = 0; step < 4; step += 1) {
      app.press('k');
    }
    app.settle();
    expect(app.screen().join('\n')).not.toContain('log-entry-39');
    app.press('g');
    app.settle();
    expect(app.screen().join('\n')).toContain('log-entry-00');

    // Press Esc to return to roster.
    app.press('escape');
    app.settle();
    expect(app.screen().join('\n')).toContain('scroller');
  });
});

describe('the status of an enrolled agent', () => {
  test('comes from its hooks when its pane reports nothing', () => {
    const now = Date.parse('2026-12-26T12:00:00.000Z');
    const observed = (ageMinutes: number, health: 'degraded' | 'healthy') => {
      const at = new Date(now - ageMinutes * 60_000).toISOString();
      return projectionFromRow(
        {
          activity: 'working',
          activity_at: at,
          activity_sequence: 1,
          attention: 'unknown',
          attention_at: null,
          attention_notification_type: null,
          attention_sequence: null,
          completion_seq: 0,
          conversation_id: 'ag_status',
          degraded_at: health === 'degraded' ? at : null,
          health,
          last_gap_sequence: null,
          last_observed_at: at,
          last_seen_completion_seq: 0,
          last_sequence: 1,
          presence: 'present',
          presence_at: at,
          presence_sequence: 1,
        },
        now,
        5 * 60_000
      );
    };
    const recorded = observed(1, 'healthy');
    const silent = { attention: null, state: 'unknown' } as const;
    const working = { attention: null, state: 'working' } as const;
    const done = { attention: null, state: 'done' } as const;
    expect(preferReportedStatus(recorded, silent)).toEqual(working);
    expect(preferReportedStatus(recorded, null)).toEqual(working);
    expect(preferReportedStatus(recorded, done)).toEqual(done);
    expect(preferReportedStatus(null, silent)).toEqual(silent);
    // A record that is too old or incomplete does not stand in for the pane.
    expect(preferReportedStatus(observed(6, 'healthy'), silent)).toEqual(
      silent
    );
    expect(preferReportedStatus(observed(1, 'degraded'), silent)).toEqual(
      silent
    );
    expect(preferReportedStatus(observed(1, 'degraded'), null).state).toBe(
      'error'
    );
  });
});
