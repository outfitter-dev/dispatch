import type { RuntimeBinding } from '../store/identity/types.js';
import type {
  managedLaunchReservation,
  ManagedLaunchReservation,
} from '../store/identity/launch-reservation.js';

export type AgentProvider = 'claude' | 'codex';

export type AgentRegistrationInput = Readonly<{
  alias?: string;
  nativeSessionId: string;
  profileKey: string;
  provider: AgentProvider;
  hostId: string;
}>;

export type AgentRegistration = Readonly<{
  authority: 'observe';
  canonicalConversationId: string;
  created: boolean;
  nativeSessionId: string;
  profileKey: string;
  provider: AgentProvider;
  hostId: string;
}>;

export type RexAssociationInput = Readonly<{
  processPid?: number;
  rexBlockId?: string;
  rexInstanceId?: string;
  rexServer?: string;
  rexSessionId?: string;
}>;

export type AuthorizeAgentInput = RexAssociationInput &
  Readonly<{
    canonicalConversationId: string;
    [managedLaunchReservation]?: ManagedLaunchReservation;
    confirm: boolean;
    expectedGeneration: number;
    /** Version of the CLI that Dispatch itself just launched. */
    launchedCliVersion?: string;
    nativeSessionId: string;
    operatorReference: string;
    profileKey: string;
    provider: AgentProvider;
    hostId: string;
  }>;

export type ManagedRuntimeBinding = RuntimeBinding &
  Readonly<{ authority: 'manage' }>;

export type AuthorizationEvidence = Readonly<{
  authorizedAt: string;
  binding: ManagedRuntimeBinding;
  currentAssociationProvesLiveness: false;
  nativeIdentityEvidence: 'operator-attestation';
  operatorReference: string;
  processLivenessVerified: false;
  rexAssociationVerified: false;
}>;
