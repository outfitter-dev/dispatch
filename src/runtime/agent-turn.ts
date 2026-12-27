import type { ObservationStore } from '../store/observations/store.js';
import { isAtTeardownBoundary } from './agent-stop.js';

export const agentActivities = [
  'blocked',
  'done',
  'error',
  'exited',
  'idle',
  'interrupted',
  'unknown',
  'working',
] as const;

export type AgentActivity = (typeof agentActivities)[number];

/** What Rex reports for each agent, by block. */
export type LiveAgentStates = ReadonlyMap<string, AgentActivity>;

export type AgentTurn = Readonly<{
  activity: AgentActivity;
  /** Whether the agent is known to be between turns. */
  ended: boolean;
}>;

/**
 * Combines what the hooks recorded with what Rex shows now. Either of them can
 * hold an agent back. Hook records go stale after a few minutes, so for an
 * agent that has been quiet for longer Rex has to confirm that it is idle.
 */
export const readAgentTurn = (
  observations: ObservationStore,
  conversationId: string,
  live: Readonly<{ blockId: string | null; states: LiveAgentStates | null }>
): AgentTurn => {
  const state =
    (live.blockId === null ? undefined : live.states?.get(live.blockId)) ??
    'unknown';
  if (state === 'working' || state === 'blocked' || state === 'error') {
    return { activity: state, ended: false };
  }
  const projection = observations.getProjection(conversationId);
  if (
    projection.isOk() &&
    projection.value.health !== 'degraded' &&
    !projection.value.freshness.stale
  ) {
    const ended = isAtTeardownBoundary(observations, conversationId);
    return {
      activity:
        ended && state !== 'unknown'
          ? state
          : projection.value.completion.state,
      ended,
    };
  }
  return { activity: state, ended: state !== 'unknown' };
};
