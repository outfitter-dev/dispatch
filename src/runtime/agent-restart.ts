import { Result } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';

import type { IdentityStore } from '../store/identity/store.js';
import type { Provider, RuntimeBinding } from '../store/identity/types.js';
import { ObservationStore } from '../store/observations/store.js';
import {
  hasUnsettledLaunch,
  readResumeTarget,
  readStartedWorker,
} from './agent-restart-records.js';
import type { ResumeTarget, StartedWorker } from './agent-restart-records.js';
import { getArmedTeardown, stopManagedAgent } from './agent-stop.js';
import type { AgentStopClient } from './agent-stop.js';
import { readAgentTurn } from './agent-turn.js';
import type { LiveAgentStates } from './agent-turn.js';
import { launchManagedAgent } from './managed-launch.js';
import type {
  ManagedLaunchClient,
  ManagedLaunchReceipt,
} from './managed-launch.js';
import { getOwnedRexWorkspace } from './rex-workspace.js';
import type { OwnedWorkspace } from './rex-workspace.js';

/** A CLI can take a while to save its session after `/exit`. */
const EXIT_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 1000;
/** How long a resumed CLI is watched for a question about trust. */
const TRUST_WATCH_MS = 8000;
const OPERATOR_REFERENCE = 'dispatch-update';

export type RestartCandidate = Readonly<{
  agentId: string;
  /** An earlier restart stopped this agent and did not resume it. */
  interrupted: boolean;
  provider: Provider;
}>;

export const restartOutcomes = [
  'deferred',
  'failed',
  'planned',
  'restarted',
  'skipped',
] as const;

export type RestartOutcome = Readonly<{
  agentId: string;
  blockId: string | null;
  generation: number | null;
  launchedVersion: string | null;
  outcome: (typeof restartOutcomes)[number];
  reason: string | null;
  /** The resumed CLI waits for a person to trust its hooks or folder. */
  waitingForTrust: boolean;
}>;

export type AgentAwaitingTrust = Readonly<{
  agentId: string;
  blockId: string;
  generation: number;
  hostId: string;
  provider: Provider;
}>;

/** Everything a restart does outside the Dispatch store. */
export type AgentRestartClient = Readonly<{
  /** Imports the latest hook captures, so that turn ends are known. */
  importHooks: (observations: ObservationStore, hostId: string) => void;
  /** Why the CLI cannot start in this folder now, or null when it can. */
  launchBlocker: (target: ResumeTarget) => string | null;
  launchClient: (
    identity: IdentityStore,
    workspace: OwnedWorkspace,
    worker: StartedWorker | null
  ) => ManagedLaunchClient;
  /** What Rex reports per block, or null when it cannot be read. */
  liveStates: (workspace: OwnedWorkspace) => LiveAgentStates | null;
  now: () => number;
  /** Puts the agent in the Attention Queue. */
  reportWaitingForTrust: (
    identity: IdentityStore,
    agent: AgentAwaitingTrust
  ) => void;
  sleep: (milliseconds: number) => Promise<void>;
  stopClient: (server: string) => AgentStopClient;
  waitsForTrust: (workspace: OwnedWorkspace, blockId: string) => boolean;
}>;

export type RestartRequest = Readonly<{
  candidates: readonly RestartCandidate[];
  hostId: string;
  /** Native sessions that must not be stopped, such as the caller's own. */
  protectedSessionIds: ReadonlySet<string>;
  /** How long to wait for agents that are in the middle of a turn. */
  waitMs: number;
}>;

type Restartable = Readonly<{
  binding: RuntimeBinding;
  candidate: RestartCandidate;
  target: ResumeTarget;
  worker: StartedWorker | null;
}>;

const withoutRestart = (
  agentId: string,
  outcome: RestartOutcome['outcome'],
  reason: string | null
): RestartOutcome => ({
  agentId,
  blockId: null,
  generation: null,
  launchedVersion: null,
  outcome,
  reason,
  waitingForTrust: false,
});

/** The facts for a restart, or the reason why this agent cannot have one. */
const prepareRestart = (
  identity: IdentityStore,
  candidate: RestartCandidate,
  protectedSessionIds: ReadonlySet<string>,
  client: AgentRestartClient
): Restartable | string => {
  const database = identity.databaseConnection();
  const current = identity.currentBinding(candidate.agentId);
  if (current.isErr() || current.value === null) {
    return 'its session could not be read';
  }
  const binding = current.value;
  if (protectedSessionIds.has(binding.nativeConversationId)) {
    return 'it runs this command';
  }
  if (getArmedTeardown(identity, candidate.agentId) !== null) {
    return 'it is set to stop at the end of its turn';
  }
  const worker = readStartedWorker(database, candidate.agentId);
  if (worker?.mode === 'oneshot') {
    return 'it runs a single task and then ends by itself';
  }
  const target = readResumeTarget(
    database,
    candidate.agentId,
    binding.generation
  );
  if (target === null) {
    return 'Dispatch has no record of how to resume it';
  }
  return client.launchBlocker(target) ?? { binding, candidate, target, worker };
};

/** Shows which agents a confirmed restart would try, and starts nothing. */
export const planAgentRestarts = (
  identity: IdentityStore,
  request: Omit<RestartRequest, 'hostId' | 'waitMs'>,
  client: AgentRestartClient
): RestartOutcome[] =>
  request.candidates.map((candidate) => {
    const prepared = prepareRestart(
      identity,
      candidate,
      request.protectedSessionIds,
      client
    );
    return typeof prepared === 'string'
      ? withoutRestart(candidate.agentId, 'skipped', prepared)
      : withoutRestart(candidate.agentId, 'planned', null);
  });

/** Ends the outdated session. Null means that it is recorded as stopped. */
const stopForRestart = async (
  identity: IdentityStore,
  { binding, candidate }: Restartable,
  hostId: string,
  workspace: OwnedWorkspace,
  observations: ObservationStore,
  client: AgentRestartClient
): Promise<RestartOutcome | null> => {
  const { rexBlockId, rexInstanceId } = binding;
  if (rexBlockId === null || rexInstanceId !== workspace.instanceId) {
    return withoutRestart(
      candidate.agentId,
      'skipped',
      'it does not run on the current Rex server'
    );
  }
  const stopClient = client.stopClient(workspace.server);
  const live = stopClient.inspectTarget({
    blockId: rexBlockId,
    expectedInstanceId: rexInstanceId,
  });
  if (live === null || live.status === 'inconclusive') {
    return withoutRestart(
      candidate.agentId,
      'failed',
      'Rex did not say whether it still runs'
    );
  }
  if (
    !live.found ||
    live.processExited ||
    live.sessionId === null ||
    live.processPid === null ||
    live.processGeneration === null
  ) {
    return withoutRestart(
      candidate.agentId,
      'skipped',
      'its process is not running'
    );
  }
  const stopped = await stopManagedAgent(
    identity,
    {
      confirm: true,
      conversationId: candidate.agentId,
      expectedBlockId: rexBlockId,
      expectedInstanceId: rexInstanceId,
      expectedProcessGeneration: live.processGeneration,
      expectedProcessPid: live.processPid,
      expectedSessionId: live.sessionId,
      gracefulTimeoutMs: EXIT_TIMEOUT_MS,
      hostId,
      operatorReference: OPERATOR_REFERENCE,
      restart: true,
    },
    stopClient,
    observations
  );
  return stopped.isErr()
    ? withoutRestart(candidate.agentId, 'failed', stopped.error.message)
    : null;
};

const resumeAgent = (
  identity: IdentityStore,
  { binding, candidate, target, worker }: Restartable,
  hostId: string,
  workspace: OwnedWorkspace,
  client: AgentRestartClient
): Result<ManagedLaunchReceipt, TrailsError> => {
  const launch = (placement: ResumeTarget['placement']) =>
    launchManagedAgent(
      identity,
      {
        canonicalConversationId: candidate.agentId,
        confirm: true,
        cwd: target.cwd,
        expectedGeneration: binding.generation,
        hostId,
        idempotencyKey: `restart:${candidate.agentId}:g${binding.generation}:${crypto.randomUUID()}`,
        nativeSessionId: target.nativeSessionId,
        operatorReference: OPERATOR_REFERENCE,
        ...(placement === undefined ? {} : { placement }),
        profileKey: target.profileKey,
        provider: target.provider,
        ...(worker === null ? {} : { workerLaunchToken: worker.launchToken }),
        workspace,
      },
      client.launchClient(identity, workspace, worker)
    );
  const first = launch(target.placement);
  // A floating launch needs an open window. Without one the agent still has to
  // come back, and nothing was created that could clash with a second try.
  return first.isErr() &&
    target.placement === 'float' &&
    !hasUnsettledLaunch(
      identity.databaseConnection(),
      candidate.agentId,
      binding.generation + 1
    )
    ? launch('detached')
    : first;
};

const restartAgent = async (
  identity: IdentityStore,
  agent: Restartable,
  hostId: string,
  workspace: OwnedWorkspace,
  observations: ObservationStore,
  client: AgentRestartClient
): Promise<RestartOutcome> => {
  const { agentId, interrupted } = agent.candidate;
  if (!interrupted) {
    const ended = await stopForRestart(
      identity,
      agent,
      hostId,
      workspace,
      observations,
      client
    );
    if (ended !== null) {
      return ended;
    }
  }
  const resumed = resumeAgent(identity, agent, hostId, workspace, client);
  if (resumed.isErr()) {
    return withoutRestart(
      agentId,
      'failed',
      `it is stopped and was not resumed: ${resumed.error.message}`
    );
  }
  const { generation, runtime } = resumed.value;
  return {
    agentId,
    blockId: runtime.blockId,
    generation,
    launchedVersion: runtime.cliVersion ?? null,
    outcome: 'restarted',
    reason: null,
    waitingForTrust: false,
  };
};

/**
 * Stops each agent once its turn has ended and resumes the same session, which
 * then runs on the installed CLI. The agent keeps its ID and its inbox and gets
 * the next generation. An agent that stays busy for the whole wait is left
 * alone.
 */
export const restartAgents = async (
  identity: IdentityStore,
  request: RestartRequest,
  client: AgentRestartClient
): Promise<Result<RestartOutcome[], TrailsError>> => {
  const owned = getOwnedRexWorkspace(identity, request.hostId);
  if (owned.isErr()) {
    return owned;
  }
  const workspace = owned.value;
  const observations = new ObservationStore(identity);
  const outcomes = new Map<string, RestartOutcome>();
  const pending = new Map<string, Restartable>();
  const watched = new Map<string, number>();
  for (const candidate of request.candidates) {
    const prepared = prepareRestart(
      identity,
      candidate,
      request.protectedSessionIds,
      client
    );
    if (typeof prepared === 'string') {
      outcomes.set(
        candidate.agentId,
        withoutRestart(candidate.agentId, 'skipped', prepared)
      );
    } else {
      pending.set(candidate.agentId, prepared);
    }
  }

  const turnOf = (agent: Restartable, states: LiveAgentStates | null) =>
    readAgentTurn(observations, agent.candidate.agentId, {
      blockId: agent.binding.rexBlockId,
      states,
    });
  const refresh = (): LiveAgentStates | null => {
    client.importHooks(observations, request.hostId);
    return client.liveStates(workspace);
  };
  const restartReady = async (): Promise<void> => {
    if (pending.size === 0) {
      return;
    }
    const states = refresh();
    for (const [agentId, agent] of pending) {
      // Others may have been restarted since the first look, so look again.
      if (
        !agent.candidate.interrupted &&
        (!turnOf(agent, states).ended || !turnOf(agent, refresh()).ended)
      ) {
        continue;
      }
      pending.delete(agentId);
      const outcome = await restartAgent(
        identity,
        agent,
        request.hostId,
        workspace,
        observations,
        client
      );
      outcomes.set(agentId, outcome);
      if (outcome.outcome === 'restarted') {
        watched.set(agentId, client.now() + TRUST_WATCH_MS);
      }
    }
  };
  const checkTrust = (): void => {
    for (const [agentId, until] of watched) {
      const outcome = outcomes.get(agentId);
      const provider = request.candidates.find(
        (candidate) => candidate.agentId === agentId
      )?.provider;
      if (
        outcome !== undefined &&
        provider !== undefined &&
        outcome.blockId !== null &&
        outcome.generation !== null &&
        client.waitsForTrust(workspace, outcome.blockId)
      ) {
        outcomes.set(agentId, { ...outcome, waitingForTrust: true });
        watched.delete(agentId);
        client.reportWaitingForTrust(identity, {
          agentId,
          blockId: outcome.blockId,
          generation: outcome.generation,
          hostId: request.hostId,
          provider,
        });
      } else if (client.now() >= until) {
        watched.delete(agentId);
      }
    }
  };

  const deadline = client.now() + request.waitMs;
  for (;;) {
    await restartReady();
    checkTrust();
    const waiting = pending.size > 0 && client.now() < deadline;
    if (!waiting && watched.size === 0) {
      break;
    }
    await client.sleep(POLL_INTERVAL_MS);
  }
  const states = pending.size === 0 ? null : client.liveStates(workspace);
  for (const [agentId, agent] of pending) {
    const { activity } = turnOf(agent, states);
    outcomes.set(
      agentId,
      withoutRestart(
        agentId,
        'deferred',
        activity === 'unknown'
          ? 'Dispatch cannot tell whether its turn has ended'
          : `its turn has not ended (${activity})`
      )
    );
  }
  return Result.ok(
    request.candidates.flatMap(({ agentId }) => outcomes.get(agentId) ?? [])
  );
};
