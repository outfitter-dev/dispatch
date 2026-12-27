import { Result } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';

import type { IdentityStore } from '../store/identity/store.js';
import { ObservationStore } from '../store/observations/store.js';
import { RESTART_OPERATOR_REFERENCE, resumeAgent } from './agent-resume.js';
import {
  forgetRequestedExit,
  readRequestedExit,
  claimRequestedExit,
} from './agent-restart-journal.js';
import type { RequestedExit } from './agent-restart-journal.js';
import {
  readLaunchedProcess,
  readResumeTarget,
  readStartedWorker,
} from './agent-restart-records.js';
import type {
  AgentRestartClient,
  Restartable,
  RestartCandidate,
} from './agent-restart-types.js';
import {
  getArmedTeardown,
  isConfirmedAbsentOrExited,
  recordTombstoneAndCloseBinding,
  RESTART_TOMBSTONE_REASON,
  stopManagedAgent,
} from './agent-stop.js';
import type { AgentStopClient } from './agent-stop.js';
import { readAgentTurn } from './agent-turn.js';
import type { LiveAgentStates } from './agent-turn.js';
import { getOwnedRexWorkspace } from './rex-workspace.js';
import type { OwnedWorkspace } from './rex-workspace.js';

/** A CLI can take a while to save its session after `/exit`. */
const EXIT_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 1000;
/** How long a resumed CLI is watched for a question about trust. */
const TRUST_WATCH_MS = 8000;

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

export type RestartRequest = Readonly<{
  candidates: readonly RestartCandidate[];
  hostId: string;
  /** Native sessions that must not be stopped, such as the caller's own. */
  protectedSessionIds: ReadonlySet<string>;
  /** How long to wait for agents that are in the middle of a turn. */
  waitMs: number;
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

const ON_ANOTHER_SERVER = 'it does not run on the current Rex server';
const ANOTHER_RUN = 'another run is restarting it';
const RUN_STATE_UNKNOWN = 'Rex did not say whether it still runs';

/**
 * Records the exit right before it goes out and takes it back only when Rex
 * refused it. Every other outcome may have reached the agent. When another run
 * sent the exit first, nothing goes out.
 */
const recordingExit = (
  identity: IdentityStore,
  stopClient: AgentStopClient,
  exit: Omit<RequestedExit, 'exitRequestedAt'>,
  now: () => number,
  onLostClaim: () => void
): AgentStopClient => ({
  ...stopClient,
  sendGracefulExit: (target) => {
    const database = identity.databaseConnection();
    const requested = { ...exit, exitRequestedAt: now() };
    if (!claimRequestedExit(database, requested)) {
      onLostClaim();
      return { method: 'send_and_enter', refused: true, sent: false };
    }
    const send = stopClient.sendGracefulExit(target);
    if (!send.sent && send.refused === true) {
      forgetRequestedExit(database, requested);
    }
    return send;
  },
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
  const { agentId } = candidate;
  const { rexBlockId, rexInstanceId } = binding;
  if (rexBlockId === null || rexInstanceId !== workspace.instanceId) {
    return withoutRestart(agentId, 'skipped', ON_ANOTHER_SERVER);
  }
  const launched = readLaunchedProcess(
    identity.databaseConnection(),
    agentId,
    binding.generation
  );
  if (launched === null || launched.blockId !== rexBlockId) {
    return withoutRestart(
      agentId,
      'skipped',
      'Dispatch has no record of its process'
    );
  }
  if (
    readRequestedExit(
      identity.databaseConnection(),
      agentId,
      binding.generation
    ) !== null
  ) {
    return withoutRestart(agentId, 'skipped', ANOTHER_RUN);
  }
  const stopClient = client.stopClient(workspace.server);
  const live = stopClient.inspectTarget({
    blockId: rexBlockId,
    expectedInstanceId: rexInstanceId,
  });
  if (live === null || live.status === 'inconclusive') {
    return withoutRestart(agentId, 'failed', RUN_STATE_UNKNOWN);
  }
  if (!live.found || live.processExited || live.sessionId === null) {
    return withoutRestart(agentId, 'skipped', 'its process is not running');
  }
  // Rex keeps a block while its program changes. Only the process that
  // Dispatch launched may be asked to exit.
  if (
    live.processPid !== launched.processPid ||
    live.processGeneration !== launched.processGeneration
  ) {
    return withoutRestart(
      agentId,
      'skipped',
      'its process does not match the one that Dispatch launched'
    );
  }
  const { processGeneration, processPid } = launched;
  let lostClaim = false;
  const stopped = await stopManagedAgent(
    identity,
    {
      confirm: true,
      conversationId: agentId,
      expectedBlockId: rexBlockId,
      expectedInstanceId: rexInstanceId,
      expectedProcessGeneration: processGeneration,
      expectedProcessPid: processPid,
      expectedSessionId: live.sessionId,
      gracefulTimeoutMs: EXIT_TIMEOUT_MS,
      hostId,
      operatorReference: RESTART_OPERATOR_REFERENCE,
      restart: true,
    },
    recordingExit(
      identity,
      stopClient,
      {
        blockId: rexBlockId,
        conversationId: agentId,
        generation: binding.generation,
        hostId,
        instanceId: rexInstanceId,
        processGeneration,
        processPid,
      },
      client.now,
      () => {
        lostClaim = true;
      }
    ),
    observations
  );
  if (lostClaim) {
    return withoutRestart(agentId, 'skipped', ANOTHER_RUN);
  }
  return stopped.isErr()
    ? withoutRestart(agentId, 'failed', stopped.error.message)
    : null;
};

/**
 * Settles an exit that an earlier run requested and did not see complete. It
 * never sends a second one: the first may still be waiting in the pane.
 */
const settleRequestedExit = (
  identity: IdentityStore,
  { binding, candidate }: Restartable,
  hostId: string,
  workspace: OwnedWorkspace,
  client: AgentRestartClient
): RestartOutcome | null => {
  const { agentId } = candidate;
  if (binding.endedAt !== null) {
    return null;
  }
  const exit = readRequestedExit(
    identity.databaseConnection(),
    agentId,
    binding.generation
  );
  if (exit === null || exit.instanceId !== workspace.instanceId) {
    return withoutRestart(agentId, 'skipped', ON_ANOTHER_SERVER);
  }
  const live = client.stopClient(workspace.server).inspectTarget({
    blockId: exit.blockId,
    expectedInstanceId: exit.instanceId,
  });
  if (isConfirmedAbsentOrExited(live, exit.instanceId)) {
    recordTombstoneAndCloseBinding(identity, {
      bindingGeneration: binding.generation,
      blockId: exit.blockId,
      conversationId: agentId,
      hostId,
      nativeSessionId: binding.nativeConversationId,
      provider: binding.provider,
      reason: RESTART_TOMBSTONE_REASON,
    });
    return null;
  }
  if (live === null || !live.found || live.processPid === null) {
    return withoutRestart(agentId, 'failed', RUN_STATE_UNKNOWN);
  }
  return withoutRestart(
    agentId,
    'failed',
    live.processPid === exit.processPid &&
      live.processGeneration === exit.processGeneration
      ? `an earlier restart sent it /exit and it still runs. End it in its pane ${exit.blockId}, then run this again to resume it`
      : `its pane ${exit.blockId} runs another process now`
  );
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
  const ended = interrupted
    ? settleRequestedExit(identity, agent, hostId, workspace, client)
    : await stopForRestart(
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
  const current = identity.currentBinding(agentId);
  if (
    current.isOk() &&
    current.value !== null &&
    current.value.generation !== agent.binding.generation
  ) {
    return withoutRestart(agentId, 'skipped', ANOTHER_RUN);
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
  const deadline = client.now() + request.waitMs;
  // Everyone gets one look, also without any wait.
  const restartReady = async (firstLook: boolean): Promise<void> => {
    if (pending.size === 0 || (!firstLook && client.now() >= deadline)) {
      return;
    }
    const states = refresh();
    for (const [agentId, agent] of pending) {
      if (!firstLook && client.now() >= deadline) {
        return;
      }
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

  await restartReady(true);
  for (;;) {
    checkTrust();
    const waiting = pending.size > 0 && client.now() < deadline;
    if (!waiting && watched.size === 0) {
      break;
    }
    await client.sleep(POLL_INTERVAL_MS);
    await restartReady(false);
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
