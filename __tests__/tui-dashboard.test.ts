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
import {
  DEFAULT_DASHBOARD_LAYER_LABEL,
  toggleFloatingDashboard,
} from '../src/tui/floating-dashboard.js';
import {
  buildDashboardOsc7501,
  formatOsc7501,
  formatOsc7577Clear,
  formatOsc7577Resume,
  sanitizeOsc7501Id,
} from '../src/tui/osc.js';
import {
  computeDashboardLayout,
  createDashboardViewOptions,
} from '../src/tui/renderer.js';
import { createDashboardSession } from '../src/tui/runner.js';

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
      msg: 'line1\nline2\t\u0007ok',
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
      env: {},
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
      env: { OSC7577_TOKEN: secretToken },
      pid: 1234,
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
        const station = identity.ensureStation({ name: 'local' }).unwrap();
        const blockedAgent = registerAgent(identity, {
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
          profileKey: 'default',
          provider: 'claude',
          stationId: station.id,
        }).unwrap();
        const workingAgent = registerAgent(identity, {
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad802',
          profileKey: 'default',
          provider: 'codex',
          stationId: station.id,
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
              nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
              profileKey: 'default',
              provider: 'claude',
              stationId: station.id,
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
              nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad802',
              profileKey: 'default',
              provider: 'codex',
              stationId: station.id,
            },
          })
          .unwrap();

        const inbox = createInboxStore(identity).unwrap();
        inbox
          .send({
            body: 'Check DIS-149 and https://github.com/outfitter-dev/dispatch-next/pull/28',
            idempotencyKey: 'tui-acceptance-msg-1',
            recipientReference: blockedAgent.canonicalConversationId,
            senderActorId: workingAgent.canonicalConversationId,
            stationId: station.id,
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
