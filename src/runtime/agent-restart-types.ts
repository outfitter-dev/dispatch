import type { IdentityStore } from '../store/identity/store.js';
import type { Provider, RuntimeBinding } from '../store/identity/types.js';
import type { ObservationStore } from '../store/observations/store.js';
import type { ResumeTarget, StartedWorker } from './agent-restart-records.js';
import type { AgentStopClient } from './agent-stop.js';
import type { LiveAgentStates } from './agent-turn.js';
import type { FindLaunched } from './managed-launch-recovery.js';
import type { ManagedLaunchClient } from './managed-launch.js';
import type { OwnedWorkspace } from './rex-workspace.js';

export type RestartCandidate = Readonly<{
  agentId: string;
  /** An earlier restart asked this agent to exit and did not resume it. */
  interrupted: boolean;
  provider: Provider;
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
  /** Looks for the process of a resume whose answer was lost. */
  findLaunched: FindLaunched;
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

export type Restartable = Readonly<{
  binding: RuntimeBinding;
  candidate: RestartCandidate;
  target: ResumeTarget;
  worker: StartedWorker | null;
}>;
