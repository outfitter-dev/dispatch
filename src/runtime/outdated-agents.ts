import { ConflictError, Result } from '@ontrails/core';

import {
  launchHostId,
  listOutdatedSessions,
  providerClis,
} from '../inspection/cli-versions.js';
import type { OutdatedSession } from '../inspection/cli-versions.js';
import type { LocalHostEnv } from '../store/identity/local-host.js';
import type { IdentityStore } from '../store/identity/store.js';
import { ObservationStore } from '../store/observations/store.js';
import type { ManagedCli } from '../versions/catalog.js';
import { planAgentRestarts, restartAgents } from './agent-restart.js';
import type { RestartOutcome } from './agent-restart.js';
import { listInterruptedRestarts } from './agent-restart-journal.js';
import type {
  AgentRestartClient,
  RestartCandidate,
} from './agent-restart-types.js';
import { countUnresolvedInboxItems } from './agent-stop.js';
import { readAgentTurn } from './agent-turn.js';
import type { AgentActivity } from './agent-turn.js';
import { getOwnedRexWorkspace } from './rex-workspace.js';

export type OutdatedAgent = Omit<OutdatedSession, 'provider'> &
  Readonly<{ activity: AgentActivity; unresolvedInboxItems: number }>;

type InstalledVersions = ReadonlyMap<ManagedCli, string | null>;

const describeSessions = (
  identity: IdentityStore,
  sessions: readonly OutdatedSession[],
  hostId: string,
  client: AgentRestartClient
): OutdatedAgent[] => {
  const workspace = getOwnedRexWorkspace(identity, hostId);
  const states = workspace.isOk() ? client.liveStates(workspace.value) : null;
  const observations = new ObservationStore(identity);
  return sessions.map(({ provider: _, ...session }) => {
    const binding = identity.currentBinding(session.agentId);
    return {
      ...session,
      activity: readAgentTurn(observations, session.agentId, {
        blockId: binding.isOk() ? (binding.value?.rexBlockId ?? null) : null,
        states,
      }).activity,
      unresolvedInboxItems: countUnresolvedInboxItems(
        identity.databaseConnection(),
        session.agentId
      ),
    };
  });
};

/** Lists the agents on older CLIs with what matters before a restart. */
export const listOutdatedAgents = (
  identity: IdentityStore,
  env: LocalHostEnv,
  installed: InstalledVersions,
  client: AgentRestartClient
): Readonly<{ agents: OutdatedAgent[]; truncated: boolean }> => {
  const database = identity.databaseConnection();
  const { sessions, truncated } = listOutdatedSessions(
    database,
    env,
    installed
  );
  const hostId = launchHostId(database, env);
  return {
    agents:
      hostId === null || sessions.length === 0
        ? []
        : describeSessions(identity, sessions, hostId, client),
    truncated,
  };
};

const restartFailure = (outcomes: readonly RestartOutcome[]): ConflictError => {
  const failed = outcomes.filter(({ outcome }) => outcome === 'failed');
  const restarted = outcomes.filter(({ outcome }) => outcome === 'restarted');
  return new ConflictError(
    [
      ...failed.map(({ agentId, reason }) => `${agentId}: ${reason}`),
      ...(restarted.length === 0
        ? []
        : [`Restarted: ${restarted.map(({ agentId }) => agentId).join(', ')}`]),
      'An agent that is stopped and was not resumed keeps its history. Run the command with --restart-outdated again to resume it.',
    ].join('\n')
  );
};

/**
 * Restarts the outdated agents, and resumes those that an earlier restart
 * stopped but could not bring back. A preview only says what would be tried.
 */
export const restartOutdatedAgents = async (
  identity: IdentityStore,
  env: LocalHostEnv,
  installed: InstalledVersions,
  request: Readonly<{ apply: boolean; waitMs: number }>,
  client: AgentRestartClient
): Promise<Result<RestartOutcome[], Error>> => {
  const database = identity.databaseConnection();
  const hostId = launchHostId(database, env);
  if (hostId === null) {
    return Result.ok([]);
  }
  const interrupted = listInterruptedRestarts(database, hostId).filter(
    ({ provider }) => installed.has(providerClis[provider])
  );
  const interruptedIds = new Set(interrupted.map(({ agentId }) => agentId));
  const candidates: RestartCandidate[] = [
    ...interrupted.map((agent) => ({ ...agent, interrupted: true })),
    ...listOutdatedSessions(database, env, installed)
      .sessions.filter(({ agentId }) => !interruptedIds.has(agentId))
      .map(({ agentId, provider }) => ({
        agentId,
        interrupted: false,
        provider,
      })),
  ];
  if (candidates.length === 0) {
    return Result.ok([]);
  }
  // A native session ID in the environment is the caller, whichever CLI it is.
  const protectedSessionIds = new Set(
    Object.values(env).filter((value) => value !== undefined)
  );
  if (!request.apply) {
    return Result.ok(
      planAgentRestarts(identity, { candidates, protectedSessionIds }, client)
    );
  }
  const restarted = await restartAgents(
    identity,
    { candidates, hostId, protectedSessionIds, waitMs: request.waitMs },
    client
  );
  return restarted.isOk() &&
    restarted.value.some(({ outcome }) => outcome === 'failed')
    ? Result.err(restartFailure(restarted.value))
    : restarted;
};
