import type {
  HostedCorrespondenceClaim,
  HostedCorrespondenceEnvelope,
  HostedCorrespondenceReceipt,
  HostedCorrespondenceRejectionReason,
  HostedCorrespondenceReply,
  HostedCorrespondenceTarget,
  HostedProviderReceipt,
} from './correspondence-types.js';
import type { HostIdentity } from './host-auth.js';
import type { InboxStore } from '../store/inbox/store.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { RuntimeBinding } from '../store/identity/types.js';

export interface LocalCorrespondenceGateway {
  authorize(operationId: string): Promise<void>;
  /**
   * Must grant each operation to one claimant, across every copy of this host's
   * ledger. A probe asks whether the claim is still available and never spends it.
   */
  claimSubmission(
    operationId: string,
    claimant: string,
    probe: boolean
  ): Promise<HostedCorrespondenceClaim>;
  recordReceipt(
    operationId: string,
    receipt: HostedProviderReceipt
  ): Promise<Pick<HostedCorrespondenceReceipt, 'id'>>;
  recordReply(
    operationId: string,
    reply: HostedCorrespondenceReply
  ): Promise<Pick<HostedCorrespondenceReceipt, 'id'>>;
  reject(
    operationId: string,
    reason: HostedCorrespondenceRejectionReason
  ): Promise<Pick<HostedCorrespondenceReceipt, 'id'>>;
  /** Restores a lost reservation for work that was already started. Permits no submission. */
  recoverReservation(
    operationId: string,
    target: HostedCorrespondenceTarget
  ): Promise<Pick<HostedCorrespondenceReceipt, 'id'>>;
  reserve(
    operationId: string,
    target: HostedCorrespondenceTarget
  ): Promise<Pick<HostedCorrespondenceReceipt, 'id'>>;
}
export interface LocalCorrespondenceOptions {
  expectedContractHash: string;
  gateway: LocalCorrespondenceGateway;
  host: HostIdentity;
  identity: IdentityStore;
  inbox: InboxStore;
  ingressEnabled(): boolean;
  now?: () => number;
  resolveSender(envelope: HostedCorrespondenceEnvelope): string | null;
  /** This trusted resolver must check the local directory grant and admitted route fingerprint. */
  resolveTarget(envelope: HostedCorrespondenceEnvelope): RuntimeBinding | null;
  /** The provider adapter must invoke assertCurrent immediately before native submission. */
  submit(input: {
    assertCurrent(): Promise<void>;
    attemptScope: string;
    idempotencyKey: string;
    localMessageId: string;
  }): Promise<HostedProviderReceipt>;
}
