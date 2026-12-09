import { extractArtifacts } from './artifacts.js';
import type { ExtractedArtifact } from './artifacts.js';
import { sortAttentionItems } from './attention-queue.js';
import type {
  AttentionQueueItem,
  AttentionResolutionType,
} from './attention-queue.js';
import type { Osc7501AttentionKind, Osc7501ChildInput } from './osc.js';

export type DashboardGroupId = 'needs_you' | 'working' | 'done' | 'idle';

export const DASHBOARD_GROUP_ORDER: readonly DashboardGroupId[] = [
  'needs_you',
  'working',
  'done',
  'idle',
];

export const DASHBOARD_GROUP_LABELS: Readonly<
  Record<DashboardGroupId, string>
> = {
  done: 'Done',
  idle: 'Idle',
  needs_you: 'Needs you',
  working: 'Working',
};

export type DashboardAgentStatus =
  | 'blocked'
  | 'done'
  | 'error'
  | 'exited'
  | 'idle'
  | 'unknown'
  | 'working';

export type DashboardAgentOrigin = 'managed' | 'observed';

export type DashboardAgentProvider =
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'unknown';

export type DashboardDetailTab = 'artifacts' | 'logs';

export type DashboardViewMode = 'attention' | 'overview';

export type AttentionBanner = Readonly<{
  kind: 'error' | 'info' | 'stale_digest';
  message: string;
}>;

export type DashboardLogEntry = Readonly<{
  kind: 'event' | 'message';
  summary: string;
  timestamp: string;
}>;

export type DashboardAgentInput = Readonly<{
  attention: Osc7501AttentionKind | null;
  bindingGeneration?: number | null;
  blockId: string | null;
  completionSeq: number;
  cwd: string | null;
  id: string;
  label: string;
  logs: readonly DashboardLogEntry[];
  messageTexts: readonly string[];
  origin: DashboardAgentOrigin;
  persistedSeenCompletionSeq?: number;
  progress: number | null;
  provider: DashboardAgentProvider;
  sessionId: string | null;
  state: DashboardAgentStatus;
  updatedAt: string | null;
  windowId: string | null;
}>;

export type DashboardAgentView = DashboardAgentInput &
  Readonly<{
    artifacts: readonly ExtractedArtifact[];
    group: DashboardGroupId;
    unseenCompletion: boolean;
  }>;

export type DashboardState = Readonly<{
  attentionBanner: AttentionBanner | null;
  attentionItems: readonly AttentionQueueItem[];
  detailTab: DashboardDetailTab;
  groups: Readonly<Record<DashboardGroupId, readonly DashboardAgentView[]>>;
  lastRefreshedAt: string | null;
  lastSeenCompletionSeq: Readonly<Record<string, number>>;
  orderedAgents: readonly DashboardAgentView[];
  quitting: boolean;
  selectedAgentId: string | null;
  selectedAttentionId: string | null;
  statusMessage: string | null;
  viewMode: DashboardViewMode;
}>;

export type DashboardKeyAction =
  | 'down'
  | 'quit'
  | 'refresh'
  | 'surface_float'
  | 'surface_split'
  | 'toggle_attention'
  | 'toggle_tab'
  | 'up';

export type DashboardEffect =
  | Readonly<{ type: 'none' }>
  | Readonly<{ type: 'quit' }>
  | Readonly<{ type: 'refresh' }>
  | Readonly<{ agent: DashboardAgentView; type: 'surface_float' }>
  | Readonly<{ agent: DashboardAgentView; type: 'surface_split' }>;

export type DashboardTransition = Readonly<{
  effect: DashboardEffect;
  state: DashboardState;
}>;

const MAX_LOGS_PER_AGENT = 50;
const MAX_ARTIFACTS_PER_AGENT = 32;

/**
 * Classifies an agent into strict priority order:
 * Needs you (blocked/error) -> Working -> Done (unseen completionSeq) -> Idle.
 */
export const classifyAgentGroup = (
  agent: Pick<DashboardAgentInput, 'completionSeq' | 'state'>,
  lastSeenCompletionSeq: number
): DashboardGroupId => {
  if (agent.state === 'blocked' || agent.state === 'error') {
    return 'needs_you';
  }
  if (agent.state === 'working') {
    return 'working';
  }
  if (agent.completionSeq > lastSeenCompletionSeq) {
    return 'done';
  }
  return 'idle';
};

const statusPriorityWithinGroup = (state: DashboardAgentStatus): number => {
  switch (state) {
    case 'blocked': {
      return 0;
    }
    case 'error': {
      return 1;
    }
    case 'working': {
      return 2;
    }
    case 'done': {
      return 3;
    }
    case 'idle': {
      return 4;
    }
    case 'unknown': {
      return 5;
    }
    case 'exited': {
      return 6;
    }
    default: {
      return 7;
    }
  }
};

const compareWithinGroup = (
  left: DashboardAgentView,
  right: DashboardAgentView
): number => {
  const stateDiff =
    statusPriorityWithinGroup(left.state) -
    statusPriorityWithinGroup(right.state);
  if (stateDiff !== 0) {
    return stateDiff;
  }
  const leftTime = left.updatedAt ?? '';
  const rightTime = right.updatedAt ?? '';
  if (leftTime !== rightTime) {
    return rightTime.localeCompare(leftTime);
  }
  const labelDiff = left.label.localeCompare(right.label);
  if (labelDiff !== 0) {
    return labelDiff;
  }
  return left.id.localeCompare(right.id);
};

const buildGroupedViews = (
  inputs: readonly DashboardAgentInput[],
  lastSeenCompletionSeq: Readonly<Record<string, number>>
): Readonly<{
  groups: Readonly<Record<DashboardGroupId, readonly DashboardAgentView[]>>;
  orderedAgents: readonly DashboardAgentView[];
}> => {
  const buckets: Record<DashboardGroupId, DashboardAgentView[]> = {
    done: [],
    idle: [],
    needs_you: [],
    working: [],
  };

  for (const input of inputs) {
    const seenSeq = Math.max(
      lastSeenCompletionSeq[input.id] ?? 0,
      input.persistedSeenCompletionSeq ?? 0
    );
    const group = classifyAgentGroup(input, seenSeq);
    const boundedLogs =
      input.logs.length > MAX_LOGS_PER_AGENT
        ? input.logs.slice(-MAX_LOGS_PER_AGENT)
        : [...input.logs];
    const artifactSources = [
      ...input.messageTexts,
      ...boundedLogs.map((entry) => entry.summary),
    ];
    const artifacts = extractArtifacts(artifactSources, {
      limit: MAX_ARTIFACTS_PER_AGENT,
    });
    buckets[group].push({
      ...input,
      artifacts,
      group,
      logs: boundedLogs,
      unseenCompletion: input.completionSeq > seenSeq,
    });
  }

  for (const groupId of DASHBOARD_GROUP_ORDER) {
    buckets[groupId].sort(compareWithinGroup);
  }

  const orderedAgents: DashboardAgentView[] = [];
  for (const groupId of DASHBOARD_GROUP_ORDER) {
    orderedAgents.push(...buckets[groupId]);
  }

  return { groups: buckets, orderedAgents };
};

export const createInitialDashboardState = (
  options: Readonly<{
    initialAgents?: readonly DashboardAgentInput[];
    initialAttentionItems?: readonly AttentionQueueItem[];
    lastSeenCompletionSeq?: Readonly<Record<string, number>>;
    refreshedAt?: string | null;
    viewMode?: DashboardViewMode;
  }> = {}
): DashboardState => {
  const seen = { ...options.lastSeenCompletionSeq };
  const { groups, orderedAgents } = buildGroupedViews(
    options.initialAgents ?? [],
    seen
  );
  const sortedAttention = sortAttentionItems(
    options.initialAttentionItems ?? []
  );
  return {
    attentionBanner: null,
    attentionItems: sortedAttention,
    detailTab: 'logs',
    groups,
    lastRefreshedAt: options.refreshedAt ?? null,
    lastSeenCompletionSeq: seen,
    orderedAgents,
    quitting: false,
    selectedAgentId: orderedAgents[0]?.id ?? null,
    selectedAttentionId: sortedAttention[0]?.id ?? null,
    statusMessage: null,
    viewMode: options.viewMode ?? 'overview',
  };
};

/**
 * Passive snapshot refresh: updates agents and grouping WITHOUT marking any
 * unseen completions as seen.
 */
export const applyDashboardSnapshot = (
  state: DashboardState,
  agents: readonly DashboardAgentInput[],
  options: Readonly<{
    attentionItems?: readonly AttentionQueueItem[];
    refreshedAt?: string | null;
    statusMessage?: string | null;
  }> = {}
): DashboardState => {
  const { groups, orderedAgents } = buildGroupedViews(
    agents,
    state.lastSeenCompletionSeq
  );
  const selectionStillPresent =
    state.selectedAgentId !== null &&
    orderedAgents.some((agent) => agent.id === state.selectedAgentId);
  const nextAttentionItems =
    options.attentionItems === undefined
      ? state.attentionItems
      : sortAttentionItems(options.attentionItems);
  const attentionStillPresent =
    state.selectedAttentionId !== null &&
    nextAttentionItems.some((item) => item.id === state.selectedAttentionId);
  return {
    ...state,
    attentionItems: nextAttentionItems,
    groups,
    lastRefreshedAt: options.refreshedAt ?? state.lastRefreshedAt,
    orderedAgents,
    selectedAgentId: selectionStillPresent
      ? state.selectedAgentId
      : (orderedAgents[0]?.id ?? null),
    selectedAttentionId: attentionStillPresent
      ? state.selectedAttentionId
      : (nextAttentionItems[0]?.id ?? null),
    statusMessage:
      options.statusMessage === undefined
        ? state.statusMessage
        : options.statusMessage,
  };
};

export const getSelectedAgent = (
  state: DashboardState
): DashboardAgentView | null => {
  if (state.selectedAgentId === null) {
    return null;
  }
  return (
    state.orderedAgents.find((agent) => agent.id === state.selectedAgentId) ??
    null
  );
};

/**
 * Explicit focus marks the agent's current `completionSeq` as seen and
 * reclassifies the roster (moving seen `Done` agents into `Idle`).
 */
export const markAgentSeen = (
  state: DashboardState,
  agentId: string
): DashboardState => {
  const target = state.orderedAgents.find((agent) => agent.id === agentId);
  if (target === undefined) {
    return state;
  }
  const previousSeen = Math.max(
    state.lastSeenCompletionSeq[agentId] ?? 0,
    target.persistedSeenCompletionSeq ?? 0
  );
  if (target.completionSeq <= previousSeen) {
    return state;
  }
  const nextSeen: Record<string, number> = {
    ...state.lastSeenCompletionSeq,
    [agentId]: target.completionSeq,
  };
  const { groups, orderedAgents } = buildGroupedViews(
    state.orderedAgents,
    nextSeen
  );
  return {
    ...state,
    groups,
    lastSeenCompletionSeq: nextSeen,
    orderedAgents,
    selectedAgentId: agentId,
  };
};

export const setDashboardStatusMessage = (
  state: DashboardState,
  statusMessage: string | null
): DashboardState => ({
  ...state,
  statusMessage,
});

/** Passive highlight/selection update — never marks `completionSeq` as seen. */
export const selectDashboardAgent = (
  state: DashboardState,
  agentId: string
): DashboardState => {
  if (
    state.selectedAgentId === agentId ||
    !state.orderedAgents.some((agent) => agent.id === agentId)
  ) {
    return state;
  }
  return {
    ...state,
    selectedAgentId: agentId,
  };
};

/** Passive detail tab switch — never marks `completionSeq` as seen. */
export const setDashboardDetailTab = (
  state: DashboardState,
  detailTab: DashboardDetailTab
): DashboardState =>
  state.detailTab === detailTab ? state : { ...state, detailTab };

export const getSelectedAttentionItem = (
  state: DashboardState
): AttentionQueueItem | null => {
  if (state.selectedAttentionId === null) {
    return null;
  }
  return (
    state.attentionItems.find(
      (item) => item.id === state.selectedAttentionId
    ) ?? null
  );
};

export const setDashboardViewMode = (
  state: DashboardState,
  viewMode: DashboardViewMode
): DashboardState => {
  if (state.viewMode === viewMode) {
    return state;
  }
  return {
    ...state,
    attentionBanner: viewMode === 'overview' ? null : state.attentionBanner,
    selectedAttentionId:
      viewMode === 'attention'
        ? (state.selectedAttentionId ?? state.attentionItems[0]?.id ?? null)
        : state.selectedAttentionId,
    viewMode,
  };
};

export const toggleAttentionView = (state: DashboardState): DashboardState =>
  setDashboardViewMode(
    state,
    state.viewMode === 'attention' ? 'overview' : 'attention'
  );

export const setAttentionBanner = (
  state: DashboardState,
  attentionBanner: AttentionBanner | null
): DashboardState => ({
  ...state,
  attentionBanner,
});

export const selectAttentionItem = (
  state: DashboardState,
  itemId: string
): DashboardState => {
  if (
    state.selectedAttentionId === itemId ||
    !state.attentionItems.some((item) => item.id === itemId)
  ) {
    return state;
  }
  return {
    ...state,
    attentionBanner: null,
    selectedAttentionId: itemId,
  };
};

export const moveAttentionSelection = (
  state: DashboardState,
  delta: -1 | 1
): DashboardState => {
  const count = state.attentionItems.length;
  if (count === 0) {
    return state;
  }
  const currentIndex = state.attentionItems.findIndex(
    (item) => item.id === state.selectedAttentionId
  );
  const baseIndex = currentIndex === -1 ? 0 : currentIndex;
  const nextIndex = (baseIndex + delta + count) % count;
  const nextItem = state.attentionItems[nextIndex];
  if (nextItem === undefined) {
    return state;
  }
  return {
    ...state,
    attentionBanner: null,
    selectedAttentionId: nextItem.id,
  };
};

export const refreshStaleAttentionItem = (
  state: DashboardState,
  refreshed: AttentionQueueItem,
  message: string
): DashboardState => {
  const withoutOld = state.attentionItems.filter(
    (item) => item.id !== refreshed.id
  );
  const nextItems = sortAttentionItems([...withoutOld, refreshed]);
  return {
    ...state,
    attentionBanner: {
      kind: 'stale_digest',
      message,
    },
    attentionItems: nextItems,
    selectedAttentionId: refreshed.id,
    statusMessage: message,
  };
};

const clearAgentStatusAfterResolution = (
  state: DashboardState,
  agentId: string,
  resolutionType: AttentionResolutionType,
  remainingItems: readonly AttentionQueueItem[]
): Readonly<{
  groups: Readonly<Record<DashboardGroupId, readonly DashboardAgentView[]>>;
  lastSeenCompletionSeq: Readonly<Record<string, number>>;
  orderedAgents: readonly DashboardAgentView[];
}> => {
  if (resolutionType === 'skipped') {
    return {
      groups: state.groups,
      lastSeenCompletionSeq: state.lastSeenCompletionSeq,
      orderedAgents: state.orderedAgents,
    };
  }
  const stillHasBlocking = remainingItems.some(
    (item) =>
      item.agentId === agentId &&
      (item.kind === 'approval' || item.kind === 'question')
  );
  let nextSeen = state.lastSeenCompletionSeq;
  const updatedInputs: DashboardAgentInput[] = state.orderedAgents.map(
    (agent) => {
      if (agent.id !== agentId) {
        return agent;
      }
      if (resolutionType === 'completion_confirmed') {
        if (agent.completionSeq > (nextSeen[agentId] ?? 0)) {
          nextSeen = { ...nextSeen, [agentId]: agent.completionSeq };
        }
        if (stillHasBlocking) {
          return agent;
        }
        return {
          ...agent,
          attention: null,
          state: agent.state === 'working' ? 'working' : 'idle',
        };
      }
      if (stillHasBlocking || agent.state !== 'blocked') {
        return agent;
      }
      return {
        ...agent,
        attention: null,
        state: 'working',
      };
    }
  );
  const rebuilt = buildGroupedViews(updatedInputs, nextSeen);
  return {
    groups: rebuilt.groups,
    lastSeenCompletionSeq: nextSeen,
    orderedAgents: rebuilt.orderedAgents,
  };
};

/**
 * Applies a successful Attention Queue resolution: removes the item, clears the
 * worker's blocked indicator when no blocking items remain, and auto-advances
 * straight to the next waiting item.
 */
export const applyAttentionResolution = (
  state: DashboardState,
  input: Readonly<{
    agentId: string;
    itemId: string;
    remainingItems: readonly AttentionQueueItem[];
    resolutionType: AttentionResolutionType;
    statusMessage: string;
  }>
): DashboardState => {
  const previousIndex = state.attentionItems.findIndex(
    (item) => item.id === input.itemId
  );
  const sortedRemaining = sortAttentionItems(input.remainingItems);
  let nextSelectedId: string | null = null;
  if (sortedRemaining.length > 0) {
    const targetIndex =
      previousIndex === -1
        ? 0
        : Math.min(previousIndex, sortedRemaining.length - 1);
    nextSelectedId = sortedRemaining[targetIndex]?.id ?? null;
  }
  const updatedRoster = clearAgentStatusAfterResolution(
    state,
    input.agentId,
    input.resolutionType,
    sortedRemaining
  );
  return {
    ...state,
    attentionBanner: null,
    attentionItems: sortedRemaining,
    groups: updatedRoster.groups,
    lastSeenCompletionSeq: updatedRoster.lastSeenCompletionSeq,
    orderedAgents: updatedRoster.orderedAgents,
    selectedAttentionId: nextSelectedId,
    statusMessage: input.statusMessage,
  };
};

const DASHBOARD_KEY_MAP: Readonly<Record<string, DashboardKeyAction>> = {
  '\u0003': 'quit',
  '\t': 'toggle_tab',
  '\n': 'surface_float',
  '\r': 'surface_float',
  '\u001BOA': 'up',
  '\u001BOB': 'down',
  '\u001B[A': 'up',
  '\u001B[B': 'down',
  '!': 'toggle_attention',
  F: 'surface_float',
  Q: 'quit',
  R: 'refresh',
  S: 'surface_split',
  T: 'toggle_attention',
  f: 'surface_float',
  j: 'down',
  k: 'up',
  q: 'quit',
  r: 'refresh',
  s: 'surface_split',
  t: 'toggle_attention',
};

/** Parses raw stdin bytes into a DashboardKeyAction, or null if unbound. */
export const parseDashboardKey = (
  input: Buffer | string
): DashboardKeyAction | null => {
  const raw = typeof input === 'string' ? input : input.toString('utf-8');
  return DASHBOARD_KEY_MAP[raw] ?? null;
};

const moveSelection = (
  state: DashboardState,
  delta: -1 | 1
): DashboardState => {
  const count = state.orderedAgents.length;
  if (count === 0) {
    return state;
  }
  const currentIndex = state.orderedAgents.findIndex(
    (agent) => agent.id === state.selectedAgentId
  );
  const baseIndex = currentIndex === -1 ? 0 : currentIndex;
  const nextIndex = (baseIndex + delta + count) % count;
  const nextAgent = state.orderedAgents[nextIndex];
  if (nextAgent === undefined) {
    return state;
  }
  // Passive navigation never marks completionSeq as seen.
  return {
    ...state,
    selectedAgentId: nextAgent.id,
  };
};

/** Pure state transition for keyboard commands. */
export const reduceDashboardAction = (
  state: DashboardState,
  action: DashboardKeyAction
): DashboardTransition => {
  switch (action) {
    case 'down': {
      return {
        effect: { type: 'none' },
        state: moveSelection(state, 1),
      };
    }
    case 'up': {
      return {
        effect: { type: 'none' },
        state: moveSelection(state, -1),
      };
    }
    case 'toggle_tab': {
      return {
        effect: { type: 'none' },
        state: {
          ...state,
          detailTab: state.detailTab === 'logs' ? 'artifacts' : 'logs',
        },
      };
    }
    case 'toggle_attention': {
      return {
        effect: { type: 'none' },
        state: toggleAttentionView(state),
      };
    }
    case 'refresh': {
      return {
        effect: { type: 'refresh' },
        state,
      };
    }
    case 'quit': {
      return {
        effect: { type: 'quit' },
        state: {
          ...state,
          quitting: true,
        },
      };
    }
    case 'surface_float': {
      const selected = getSelectedAgent(state);
      if (selected === null) {
        return {
          effect: { type: 'none' },
          state: setDashboardStatusMessage(state, 'No agent selected'),
        };
      }
      const nextState = markAgentSeen(state, selected.id);
      return {
        effect: { agent: selected, type: 'surface_float' },
        state: nextState,
      };
    }
    case 'surface_split': {
      const selected = getSelectedAgent(state);
      if (selected === null) {
        return {
          effect: { type: 'none' },
          state: setDashboardStatusMessage(state, 'No agent selected'),
        };
      }
      const nextState = markAgentSeen(state, selected.id);
      return {
        effect: { agent: selected, type: 'surface_split' },
        state: nextState,
      };
    }
    default: {
      return {
        effect: { type: 'none' },
        state,
      };
    }
  }
};

const toChildOscState = (
  agent: DashboardAgentView
): Osc7501ChildInput['state'] => {
  if (agent.state === 'blocked') {
    return 'blocked';
  }
  if (agent.state === 'error') {
    return 'error';
  }
  if (agent.state === 'working') {
    return 'working';
  }
  if (agent.unseenCompletion) {
    return 'done';
  }
  return 'idle';
};

/** Projects the current dashboard roster into hierarchical OSC 7501 child records. */
export const dashboardStateToOsc7501Children = (
  state: DashboardState
): Osc7501ChildInput[] =>
  state.orderedAgents.map((agent) => ({
    attention: agent.state === 'blocked' ? agent.attention : null,
    id: agent.id,
    label: agent.label,
    msg: agent.logs.at(-1)?.summary,
    progress: agent.progress,
    state: toChildOscState(agent),
  }));
