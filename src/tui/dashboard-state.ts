import { extractArtifacts } from './artifacts.js';
import type { ExtractedArtifact } from './artifacts.js';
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

export type DashboardLogEntry = Readonly<{
  kind: 'event' | 'message';
  summary: string;
  timestamp: string;
}>;

export type DashboardAgentInput = Readonly<{
  attention: Osc7501AttentionKind | null;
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
  detailTab: DashboardDetailTab;
  groups: Readonly<Record<DashboardGroupId, readonly DashboardAgentView[]>>;
  lastRefreshedAt: string | null;
  lastSeenCompletionSeq: Readonly<Record<string, number>>;
  orderedAgents: readonly DashboardAgentView[];
  quitting: boolean;
  selectedAgentId: string | null;
  statusMessage: string | null;
}>;

export type DashboardKeyAction =
  | 'down'
  | 'quit'
  | 'refresh'
  | 'surface_float'
  | 'surface_split'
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
    lastSeenCompletionSeq?: Readonly<Record<string, number>>;
    refreshedAt?: string | null;
  }> = {}
): DashboardState => {
  const seen = { ...options.lastSeenCompletionSeq };
  const { groups, orderedAgents } = buildGroupedViews(
    options.initialAgents ?? [],
    seen
  );
  return {
    detailTab: 'logs',
    groups,
    lastRefreshedAt: options.refreshedAt ?? null,
    lastSeenCompletionSeq: seen,
    orderedAgents,
    quitting: false,
    selectedAgentId: orderedAgents[0]?.id ?? null,
    statusMessage: null,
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
  return {
    ...state,
    groups,
    lastRefreshedAt: options.refreshedAt ?? state.lastRefreshedAt,
    orderedAgents,
    selectedAgentId: selectionStillPresent
      ? state.selectedAgentId
      : (orderedAgents[0]?.id ?? null),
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

/** Parses raw stdin bytes into a DashboardKeyAction, or null if unbound. */
export const parseDashboardKey = (
  input: Buffer | string
): DashboardKeyAction | null => {
  const raw = typeof input === 'string' ? input : input.toString('utf-8');
  switch (raw) {
    case '\u0003':
    case 'q':
    case 'Q': {
      return 'quit';
    }
    case 'j':
    case '\u001B[B':
    case '\u001BOB': {
      return 'down';
    }
    case 'k':
    case '\u001B[A':
    case '\u001BOA': {
      return 'up';
    }
    case '\r':
    case '\n':
    case 'f':
    case 'F': {
      return 'surface_float';
    }
    case 's':
    case 'S': {
      return 'surface_split';
    }
    case '\t': {
      return 'toggle_tab';
    }
    case 'r':
    case 'R': {
      return 'refresh';
    }
    default: {
      return null;
    }
  }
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
