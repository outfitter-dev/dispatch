import { runApp } from 'tui';
import type { AppAgent, TerminalInput, TerminalOutput } from 'tui';

import { createRexBlockLifecycleClient } from '../runtime/rex-block-lifecycle.js';
import type { RexBlockLifecycleClient } from '../runtime/rex-block-lifecycle.js';
import type { OwnedWorkspace } from '../runtime/rex-workspace.js';
import {
  applyDashboardSnapshot,
  createInitialDashboardState,
  dashboardStateToOsc7501Children,
  getSelectedAgent,
  markAgentSeen,
  selectDashboardAgent,
  setDashboardDetailTab,
  setDashboardStatusMessage,
} from './dashboard-state.js';
import type { DashboardDetailTab, DashboardState } from './dashboard-state.js';
import type { DashboardSnapshotResult } from './data-source.js';
import {
  buildDashboardOsc7501,
  formatOsc7577Clear,
  formatOsc7577Resume,
} from './osc.js';
import { createDashboardViewOptions } from './renderer.js';
import type { DashboardViewCallbacks } from './renderer.js';

export type OscWriter = Readonly<{
  write: (chunk: string) => unknown;
}>;

export type RunDashboardTuiOptions = Readonly<{
  agent?: AppAgent;
  anchorBlockId?: string;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  input?: TerminalInput;
  lifecycleClient?: RexBlockLifecycleClient;
  loadSnapshot: () => DashboardSnapshotResult;
  onAgentFocused?: (agentId: string) => void;
  onClose?: () => void;
  oscOutput?: OscWriter;
  output?: TerminalOutput;
  pid?: number;
  pollIntervalMs?: number;
  resumeArgv?: readonly string[];
  server?: string;
}>;

export interface DashboardRuntime {
  callbacks: DashboardViewCallbacks;
  done: () => Promise<number>;
  refresh: () => void;
  state: () => DashboardState;
  stop: () => void;
}

const buildRootSummary = (state: DashboardState): string =>
  `needs=${String(state.groups.needs_you.length)} working=${String(state.groups.working.length)} done=${String(state.groups.done.length)} idle=${String(state.groups.idle.length)}`;

const resolveSurfaceAnchors = (input: {
  blockId: string;
  env: Readonly<Record<string, string | undefined>>;
  explicitAnchor: string | undefined;
  targetSessionId: string | undefined;
  workspace: OwnedWorkspace | null;
}): Readonly<{
  fallbackAnchor: string | undefined;
  initialAnchor: string | undefined;
  usedEnvAnchor: boolean;
}> => {
  const { blockId, env, explicitAnchor, targetSessionId, workspace } = input;
  const envBlock = env.REX_BLOCK;
  const envMatchesSession =
    envBlock !== undefined &&
    envBlock.length > 0 &&
    envBlock !== blockId &&
    targetSessionId !== undefined &&
    env.REX_SESSION === targetSessionId;
  const workspaceStarter =
    workspace !== null &&
    workspace.starterBlockId !== blockId &&
    (targetSessionId === undefined || workspace.sessionId === targetSessionId)
      ? workspace.starterBlockId
      : undefined;
  if (explicitAnchor !== undefined) {
    return {
      fallbackAnchor: undefined,
      initialAnchor: explicitAnchor,
      usedEnvAnchor: false,
    };
  }
  if (envMatchesSession) {
    return {
      fallbackAnchor: workspaceStarter,
      initialAnchor: envBlock,
      usedEnvAnchor: true,
    };
  }
  return {
    fallbackAnchor: undefined,
    initialAnchor: workspaceStarter,
    usedEnvAnchor: false,
  };
};

/**
 * Coordinates Dispatch state, hierarchical OSC 7501 / signed OSC 7577 emission,
 * periodic polling, and Rex block surfacing behind Vercel Labs' `tui` SDK view.
 */
export const createDashboardSession = (
  options: RunDashboardTuiOptions,
  onStateChange?: () => void
): Readonly<{
  callbacks: DashboardViewCallbacks;
  emitStartupOsc: () => void;
  emitShutdownOsc: () => void;
  refresh: () => void;
  state: () => DashboardState;
  surfaceAgent: (mode: 'float' | 'split', agentId?: string) => void;
}> => {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const oscOut: OscWriter =
    options.oscOutput ?? options.output ?? process.stdout;

  let currentState = createInitialDashboardState();
  let currentWorkspace: OwnedWorkspace | null = null;
  let emittedChildIds = new Set<string>();
  let lastOscSignature = '';
  let lifecycle = options.lifecycleClient ?? null;
  let lifecycleServer = options.server ?? null;

  const emitOsc7501 = (): void => {
    const children = dashboardStateToOsc7501Children(currentState);
    const plan = buildDashboardOsc7501(children, emittedChildIds, {
      app: 'dispatch',
      rootMessage: buildRootSummary(currentState),
    });
    const signature = plan.sequences.join('');
    emittedChildIds = new Set(plan.activeChildIds);
    if (signature !== lastOscSignature) {
      lastOscSignature = signature;
      oscOut.write(signature);
    }
  };

  const resolveLifecycleClient = (): RexBlockLifecycleClient | null => {
    if (lifecycle !== null) {
      return lifecycle;
    }
    const targetServer = options.server ?? currentWorkspace?.server ?? null;
    if (targetServer === null) {
      return null;
    }
    if (lifecycleServer !== targetServer || lifecycle === null) {
      lifecycleServer = targetServer;
      lifecycle = createRexBlockLifecycleClient(targetServer);
    }
    return lifecycle;
  };

  const surfaceAgent = (
    mode: 'float' | 'split',
    explicitAgentId?: string
  ): void => {
    if (explicitAgentId !== undefined) {
      currentState = selectDashboardAgent(currentState, explicitAgentId);
    }
    const selected = getSelectedAgent(currentState);
    if (selected === null) {
      currentState = setDashboardStatusMessage(
        currentState,
        'No agent selected'
      );
      onStateChange?.();
      return;
    }
    if (selected.blockId === null) {
      currentState = setDashboardStatusMessage(
        currentState,
        `Agent ${selected.label} has no live Rex block to surface`
      );
      emitOsc7501();
      onStateChange?.();
      return;
    }
    const client = resolveLifecycleClient();
    if (client === null) {
      currentState = setDashboardStatusMessage(
        currentState,
        'No Rex server configured to surface agent block'
      );
      emitOsc7501();
      onStateChange?.();
      return;
    }
    const targetSessionId =
      selected.sessionId ?? currentWorkspace?.sessionId ?? undefined;
    const anchors = resolveSurfaceAnchors({
      blockId: selected.blockId,
      env,
      explicitAnchor: options.anchorBlockId,
      targetSessionId,
      workspace: currentWorkspace,
    });
    const attachInput = {
      anchorBlockId: anchors.initialAnchor,
      authorizedSessionId: targetSessionId,
      blockId: selected.blockId,
      expectedInstanceId: currentWorkspace?.instanceId,
      focus: true,
      layerState: 'toggle' as const,
      mode,
    };
    let result = client.attach(attachInput);
    if (
      result.isErr() &&
      anchors.usedEnvAnchor &&
      result.error.message.includes('anchor_not_placed')
    ) {
      result = client.attach({
        ...attachInput,
        anchorBlockId: anchors.fallbackAnchor,
      });
    }
    if (result.isOk() && result.value.action !== 'minimized') {
      currentState = markAgentSeen(currentState, selected.id);
      options.onAgentFocused?.(selected.id);
    }
    const statusMessage = result.isErr()
      ? `Surface failed: ${result.error.message}`
      : `${result.value.action} ${selected.label} (${result.value.blockId})`;
    currentState = setDashboardStatusMessage(currentState, statusMessage);
    emitOsc7501();
    onStateChange?.();
  };

  const refresh = (): void => {
    const snapshot = options.loadSnapshot();
    currentWorkspace = snapshot.workspace;
    currentState = applyDashboardSnapshot(currentState, snapshot.agents, {
      refreshedAt: snapshot.refreshedAt,
      statusMessage: snapshot.warning ?? currentState.statusMessage,
    });
    emitOsc7501();
    onStateChange?.();
  };

  const emitStartupOsc = (): void => {
    if (options.resumeArgv !== undefined && options.resumeArgv.length > 0) {
      const resume = formatOsc7577Resume({
        argv: options.resumeArgv,
        cwd: options.cwd,
        env,
        pid,
      });
      if (resume.sequence !== null) {
        oscOut.write(resume.sequence);
      }
    }
  };

  const emitShutdownOsc = (): void => {
    const clear7577 = formatOsc7577Clear({ env, pid });
    if (clear7577.sequence !== null) {
      oscOut.write(clear7577.sequence);
    }
    if (emittedChildIds.size > 0) {
      const clear7501 = buildDashboardOsc7501([], emittedChildIds, {
        app: 'dispatch',
      });
      oscOut.write(clear7501.sequences.join(''));
      emittedChildIds = new Set();
    }
  };

  const callbacks: DashboardViewCallbacks = {
    getState: () => currentState,
    onHighlightAgent: (agentId) => {
      // Passive highlight: never marks completionSeq as seen.
      const next = selectDashboardAgent(currentState, agentId);
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onQuit: () => {
      // Replaced by runDashboardTui when bound to runApp.
    },
    onRefresh: refresh,
    onSelectDetailTab: (tab: DashboardDetailTab) => {
      const next = setDashboardDetailTab(currentState, tab);
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onSurfaceFloat: (agentId) => {
      surfaceAgent('float', agentId);
    },
    onSurfaceSplit: (agentId) => {
      surfaceAgent('split', agentId);
    },
    onToggleDetailTab: () => {
      const nextTab: DashboardDetailTab =
        currentState.detailTab === 'logs' ? 'artifacts' : 'logs';
      currentState = setDashboardDetailTab(currentState, nextTab);
      onStateChange?.();
    },
  };

  return {
    callbacks,
    emitShutdownOsc,
    emitStartupOsc,
    refresh,
    state: () => currentState,
    surfaceAgent,
  };
};

/**
 * Starts the live Dispatch overview TUI using Vercel Labs' `tui` `runApp`,
 * wiring periodic polling, OSC 7501/7577 emission, and clean shutdown.
 */
export const runDashboardTui = (
  options: RunDashboardTuiOptions
): DashboardRuntime => {
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 1000);
  let appRef: ReturnType<typeof runApp> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let cleanedUp = false;

  const session = createDashboardSession(options, () => {
    appRef?.redraw();
  });

  const cleanup = (): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    session.emitShutdownOsc();
    options.onClose?.();
  };

  const boundCallbacks: DashboardViewCallbacks = {
    ...session.callbacks,
    onQuit: () => {
      cleanup();
      appRef?.stop();
    },
  };

  const viewOptions = createDashboardViewOptions(boundCallbacks);
  session.emitStartupOsc();
  session.refresh();

  appRef = runApp({
    ...viewOptions,
    agent: options.agent,
    input: options.input,
    onSignal: () => {
      cleanup();
    },
    output: options.output,
  });

  timer = setInterval(() => {
    session.refresh();
  }, pollIntervalMs);

  return {
    callbacks: boundCallbacks,
    done: async () => {
      const code = await appRef.done();
      cleanup();
      return code;
    },
    refresh: () => {
      session.refresh();
    },
    state: () => session.state(),
    stop: () => {
      cleanup();
      appRef?.stop();
    },
  };
};
