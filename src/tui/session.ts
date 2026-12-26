import type { Result } from '@ontrails/core';
import { formatOsc7577Clear, formatOsc7577Resume } from '@ontrails/tui';

import {
  createRexBlockLifecycleClient,
  isAnchorNotPlaced,
} from '../runtime/rex-block-lifecycle.js';
import type {
  AttachBlockReceipt,
  RexBlockLifecycleClient,
} from '../runtime/rex-block-lifecycle.js';
import type { OwnedWorkspace } from '../runtime/rex-workspace.js';
import type {
  AttentionQueueItem,
  AttentionQueueStore,
  AttentionResolutionAction,
  AttentionResolutionType,
  ResolveAttentionItemInput,
  ResolveAttentionOutcome,
} from './attention-queue.js';
import {
  applyAttentionResolution,
  applyDashboardSnapshot,
  createInitialDashboardState,
  dashboardStateToOsc7501Children,
  getSelectedAgent,
  getSelectedAttentionItem,
  markAgentSeen,
  moveAttentionSelection,
  refreshStaleAttentionItem,
  selectAttentionItem,
  selectDashboardAgent,
  setAttentionBanner,
  setDashboardDetailTab,
  setDashboardStatusMessage,
  setDashboardViewMode,
} from './dashboard-state.js';
import type {
  DashboardDetailTab,
  DashboardState,
  DashboardViewMode,
} from './dashboard-state.js';
import type { DashboardSnapshotResult } from './data-source.js';
import { buildDashboardOsc7501 } from './osc.js';
import type { DashboardViewCallbacks } from './renderer.js';

export type OscWriter = Readonly<{
  write: (sequence: string) => unknown;
}>;

/** Attaches a block through the topo, for blocks in the owned workspace. */
export type AttachOwnedBlock = (
  input: Readonly<{
    anchorBlockId: string | undefined;
    blockId: string;
    hostId: string;
    mode: 'float' | 'split';
  }>
) => Promise<Result<AttachBlockReceipt, Error>>;

export type DashboardSessionOptions = Readonly<{
  anchorBlockId?: string;
  attachOwnedBlock?: AttachOwnedBlock;
  attentionQueue?: AttentionQueueStore;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  initialViewMode?: DashboardViewMode;
  lifecycleClient?: RexBlockLifecycleClient;
  listAttentionItems?: () => readonly AttentionQueueItem[];
  loadSnapshot: () => DashboardSnapshotResult;
  onAgentFocused?: (agentId: string) => void;
  operatorActorId?: string;
  oscOutput?: OscWriter;
  pid?: number;
  resolveAttention?: (
    input: ResolveAttentionItemInput
  ) => ResolveAttentionOutcome;
  resumeArgv?: readonly string[];
  server?: string;
}>;

const buildRootSummary = (state: DashboardState): string =>
  `needs=${String(state.groups.needs_you.length)} working=${String(state.groups.working.length)} done=${String(state.groups.done.length)} idle=${String(state.groups.idle.length)}`;

/**
 * Lists the anchors to try in order. The last entry, undefined, lets Rex choose
 * any placed block, or open a window when the session has none.
 */
const surfaceAnchorCandidates = (input: {
  blockId: string;
  env: Readonly<Record<string, string | undefined>>;
  explicitAnchor: string | undefined;
  targetSessionId: string | undefined;
  workspace: OwnedWorkspace | null;
}): readonly (string | undefined)[] => {
  const { blockId, env, explicitAnchor, targetSessionId, workspace } = input;
  if (explicitAnchor !== undefined) {
    return [explicitAnchor];
  }
  const envAnchor =
    targetSessionId !== undefined && env.REX_SESSION === targetSessionId
      ? env.REX_BLOCK
      : undefined;
  const starter =
    targetSessionId === undefined || workspace?.sessionId === targetSessionId
      ? workspace?.starterBlockId
      : undefined;
  return [
    ...[envAnchor, starter].filter(
      (anchor): anchor is string => Boolean(anchor) && anchor !== blockId
    ),
    undefined,
  ];
};

const formatResolutionStatus = (
  label: string,
  resolutionType: AttentionResolutionType,
  choiceIndex: number | null,
  remainingCount: number
): string => {
  const remainingTag = `(${String(remainingCount)} remaining)`;
  if (resolutionType === 'approved') {
    return `Approved ${label} ${remainingTag}`;
  }
  if (resolutionType === 'answered') {
    return `Answered ${label} [#${String(choiceIndex ?? 0)}] ${remainingTag}`;
  }
  if (resolutionType === 'completion_confirmed') {
    return `Confirmed completion for ${label} ${remainingTag}`;
  }
  return `Skipped ${label} ${remainingTag}`;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Coordinates Dispatch state, hierarchical OSC 7501 / signed OSC 7577 emission,
 * snapshot refreshes, Attention Queue triage, and Rex block surfacing. It knows
 * nothing of the terminal: `runDashboardTui` mounts it.
 */
export const createDashboardSession = (
  options: DashboardSessionOptions,
  onStateChange?: () => void
): Readonly<{
  callbacks: DashboardViewCallbacks;
  emitShutdownOsc: () => void;
  emitStartupOsc: () => void;
  /** Shows a notice unless something more important is on the status line. */
  notify: (message: string) => void;
  refresh: () => void;
  resolveSelectedAttention: (
    action: AttentionResolutionAction
  ) => ResolveAttentionOutcome | null;
  state: () => DashboardState;
  surfaceAgent: (mode: 'float' | 'split', agentId?: string) => void;
}> => {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const oscOut: OscWriter = options.oscOutput ?? process.stdout;

  let currentState = createInitialDashboardState({
    viewMode: options.initialViewMode,
  });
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

  /**
   * The topo attaches blocks of the owned workspace. An agent that runs in
   * another session, or behind another server, is attached directly.
   */
  const attachThroughTopo = (
    targetSessionId: string | undefined
  ): { attach: AttachOwnedBlock; hostId: string } | null =>
    options.attachOwnedBlock !== undefined &&
    currentWorkspace !== null &&
    targetSessionId === currentWorkspace.sessionId &&
    (options.server === undefined || options.server === currentWorkspace.server)
      ? { attach: options.attachOwnedBlock, hostId: currentWorkspace.hostId }
      : null;

  const attachToClient = async (
    mode: 'float' | 'split',
    blockId: string,
    label: string,
    attachOptions: Readonly<{
      markSeenAgentId?: string;
      sessionId?: string | null;
    }> = {}
  ): Promise<void> => {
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
      attachOptions.sessionId ?? currentWorkspace?.sessionId ?? undefined;
    const [firstAnchor, ...otherAnchors] = surfaceAnchorCandidates({
      blockId,
      env,
      explicitAnchor: options.anchorBlockId,
      targetSessionId,
      workspace: currentWorkspace,
    });
    const topo = attachThroughTopo(targetSessionId);
    const attachBeside = (anchorBlockId: string | undefined) =>
      topo === null
        ? client.attach({
            anchorBlockId,
            authorizedSessionId: targetSessionId,
            blockId,
            expectedInstanceId: currentWorkspace?.instanceId,
            focus: true,
            layerState: 'toggle',
            mode,
          })
        : topo.attach({ anchorBlockId, blockId, hostId: topo.hostId, mode });
    let attached = attachBeside(firstAnchor);
    // Only the topo answers later. A direct attach is done when the key that
    // asked for it returns.
    let result = attached instanceof Promise ? await attached : attached;
    for (const anchor of otherAnchors) {
      if (result.isOk() || !isAnchorNotPlaced(result.error)) {
        break;
      }
      attached = attachBeside(anchor);
      result = attached instanceof Promise ? await attached : attached;
    }
    if (
      attachOptions.markSeenAgentId !== undefined &&
      result.isOk() &&
      result.value.action !== 'minimized'
    ) {
      currentState = markAgentSeen(currentState, attachOptions.markSeenAgentId);
      options.onAgentFocused?.(attachOptions.markSeenAgentId);
    }
    const statusMessage = result.isErr()
      ? `Surface failed: ${result.error.message}`
      : `${result.value.action} ${label} (${result.value.blockId})`;
    currentState = setDashboardStatusMessage(currentState, statusMessage);
    emitOsc7501();
    onStateChange?.();
  };

  const attachBlock = async (
    ...request: Parameters<typeof attachToClient>
  ): Promise<void> => {
    try {
      await attachToClient(...request);
    } catch (error) {
      // The direct client throws when Rex is missing or does not answer.
      currentState = setDashboardStatusMessage(
        currentState,
        `Surface failed: ${errorMessage(error)}`
      );
      emitOsc7501();
      onStateChange?.();
    }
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
    void attachBlock(mode, selected.blockId, selected.label, {
      markSeenAgentId: selected.id,
      sessionId: selected.sessionId,
    });
  };

  const loadPendingAttention = (
    snapshotItems?: readonly AttentionQueueItem[]
  ): readonly AttentionQueueItem[] | undefined => {
    if (options.attentionQueue !== undefined) {
      return options.attentionQueue.listPending();
    }
    if (options.listAttentionItems !== undefined) {
      return options.listAttentionItems();
    }
    return snapshotItems;
  };

  /** After a decision, the next poll can supply the list this read could not. */
  const reloadPendingAttention = ():
    | readonly AttentionQueueItem[]
    | undefined => {
    try {
      return loadPendingAttention();
    } catch {
      return undefined;
    }
  };

  const executeAttentionResolve = (
    input: ResolveAttentionItemInput
  ): ResolveAttentionOutcome => {
    try {
      if (options.attentionQueue !== undefined) {
        return options.attentionQueue.resolve(input);
      }
      if (options.resolveAttention !== undefined) {
        return options.resolveAttention(input);
      }
    } catch (error) {
      return {
        item: null,
        message: `Decision not recorded: ${errorMessage(error)}`,
        ok: false,
        reason: 'delivery_failed',
      };
    }
    return {
      item: null,
      message: 'Attention Queue store unavailable',
      ok: false,
      reason: 'not_found',
    };
  };

  const resolveSelectedAttention = (
    action: AttentionResolutionAction
  ): ResolveAttentionOutcome | null => {
    const selected = getSelectedAttentionItem(currentState);
    if (selected === null) {
      currentState = setDashboardStatusMessage(
        currentState,
        'No waiting attention item selected'
      );
      onStateChange?.();
      return null;
    }

    const outcome = executeAttentionResolve({
      action,
      actorId: options.operatorActorId,
      expectedDigest: selected.contentDigest,
      itemId: selected.id,
    });

    if (!outcome.ok) {
      if (outcome.reason === 'stale_digest') {
        const message = `Scope changed for ${outcome.item.agentLabel} — preview refreshed (sha256:${outcome.currentDigest.slice(0, 12)}). Review and confirm again.`;
        currentState = refreshStaleAttentionItem(
          currentState,
          outcome.item,
          message
        );
      } else {
        const nextBanner = {
          kind:
            outcome.reason === 'already_resolved'
              ? ('info' as const)
              : ('error' as const),
          message: outcome.message,
        };
        currentState = setAttentionBanner(
          setDashboardStatusMessage(currentState, outcome.message),
          nextBanner
        );
        if (outcome.reason === 'already_resolved') {
          const remaining = reloadPendingAttention();
          if (remaining !== undefined) {
            currentState = applyDashboardSnapshot(
              currentState,
              currentState.orderedAgents,
              { attentionItems: remaining }
            );
          }
        }
      }
      onStateChange?.();
      return outcome;
    }

    const remaining =
      reloadPendingAttention() ??
      currentState.attentionItems.filter((item) => item.id !== selected.id);
    const statusMessage = formatResolutionStatus(
      selected.agentLabel,
      outcome.resolution.resolutionType,
      outcome.resolution.choiceIndex,
      remaining.length
    );
    currentState = applyAttentionResolution(currentState, {
      agentId: selected.agentId,
      itemId: selected.id,
      remainingItems: remaining,
      resolutionType: outcome.resolution.resolutionType,
      statusMessage,
    });
    emitOsc7501();
    onStateChange?.();
    return outcome;
  };

  const surfaceAttentionWorker = (): void => {
    const selected = getSelectedAttentionItem(currentState);
    if (selected === null) {
      currentState = setDashboardStatusMessage(
        currentState,
        'No waiting attention item selected'
      );
      onStateChange?.();
      return;
    }
    if (
      currentState.orderedAgents.some((agent) => agent.id === selected.agentId)
    ) {
      surfaceAgent('float', selected.agentId);
      return;
    }
    if (selected.blockId === null) {
      currentState = setDashboardStatusMessage(
        currentState,
        `Agent ${selected.agentLabel} has no live Rex block to surface`
      );
      onStateChange?.();
      return;
    }
    void attachBlock('float', selected.blockId, selected.agentLabel);
  };

  let refreshFailure: string | null = null;

  /** One failed poll keeps the last snapshot on screen; the next poll retries. */
  const refresh = (): void => {
    try {
      const snapshot = options.loadSnapshot();
      const attentionItems = loadPendingAttention(snapshot.attentionItems);
      currentWorkspace = snapshot.workspace;
      const carriedMessage =
        currentState.statusMessage === refreshFailure
          ? null
          : currentState.statusMessage;
      refreshFailure = null;
      currentState = applyDashboardSnapshot(currentState, snapshot.agents, {
        attentionItems,
        refreshedAt: snapshot.refreshedAt,
        statusMessage: snapshot.warning ?? carriedMessage,
      });
    } catch (error) {
      refreshFailure = `Refresh failed: ${errorMessage(error)}`;
      currentState = setDashboardStatusMessage(currentState, refreshFailure);
    }
    emitOsc7501();
    onStateChange?.();
  };

  const emitStartupOsc = (): void => {
    if (options.resumeArgv !== undefined && options.resumeArgv.length > 0) {
      const resume = formatOsc7577Resume({
        argv: options.resumeArgv,
        cwd: options.cwd,
        pid,
        token: env.OSC7577_TOKEN,
      });
      if (resume.sequence !== null) {
        oscOut.write(resume.sequence);
      }
    }
  };

  const emitShutdownOsc = (): void => {
    const clear7577 = formatOsc7577Clear({
      pid,
      token: env.OSC7577_TOKEN,
    });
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
    onAnswerAttention: (choiceIndex) => {
      resolveSelectedAttention({ choiceIndex, type: 'answer' });
    },
    onApproveAttention: () => {
      resolveSelectedAttention({ type: 'approve' });
    },
    onCloseAttention: () => {
      const next = setDashboardViewMode(currentState, 'overview');
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onConfirmAttention: () => {
      resolveSelectedAttention({ type: 'confirm' });
    },
    onHighlightAgent: (agentId) => {
      // Passive highlight: never marks completionSeq as seen.
      const next = selectDashboardAgent(currentState, agentId);
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onHighlightAttention: (itemId) => {
      const next = selectAttentionItem(currentState, itemId);
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onMoveAttention: (delta) => {
      const next = moveAttentionSelection(currentState, delta);
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onOpenAttention: () => {
      const next = setDashboardViewMode(currentState, 'attention');
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onQuit: () => {
      // Replaced by runDashboardTui, which owns the running surface.
    },
    onRefresh: refresh,
    onSelectDetailTab: (tab: DashboardDetailTab) => {
      const next = setDashboardDetailTab(currentState, tab);
      if (next !== currentState) {
        currentState = next;
        onStateChange?.();
      }
    },
    onSkipAttention: () => {
      resolveSelectedAttention({ type: 'skip' });
    },
    onSurfaceAttentionWorker: surfaceAttentionWorker,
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

  const notify = (message: string): void => {
    if (currentState.statusMessage === null) {
      currentState = setDashboardStatusMessage(currentState, message);
      onStateChange?.();
    }
  };

  return {
    callbacks,
    emitShutdownOsc,
    emitStartupOsc,
    notify,
    refresh,
    resolveSelectedAttention,
    state: () => currentState,
    surfaceAgent,
  };
};
