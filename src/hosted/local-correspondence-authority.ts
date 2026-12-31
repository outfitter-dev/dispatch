import type {
  HostedCorrespondenceEnvelope,
  HostedCorrespondenceRejectionReason,
} from './correspondence-types.js';
import { CLAUDE_PROJECT_ATTEMPT_SCOPE } from '../delivery/claude-project.js';
import { CLAUDE_PROJECT_PROFILE } from '../delivery/claude-project-targets.js';
import { CODEX_ATTEMPT_SCOPE } from '../delivery/codex.js';
import { isCodexQueueThreadId } from '../providers/codex-queue.js';
import type { RuntimeBinding } from '../store/identity/types.js';
import type { LocalCorrespondenceOptions } from './local-correspondence-types.js';

export class LocalCorrespondencePolicyError extends Error {
  readonly reason: HostedCorrespondenceRejectionReason;
  constructor(reason: HostedCorrespondenceRejectionReason) {
    super(reason);
    this.reason = reason;
    this.name = 'LocalCorrespondencePolicyError';
  }
}
const deny = (reason: HostedCorrespondenceRejectionReason): never => {
  throw new LocalCorrespondencePolicyError(reason);
};

const currentMatches = (
  current: RuntimeBinding | null,
  binding: RuntimeBinding
) =>
  current !== null &&
  current.endedAt === null &&
  current.authority === 'manage' &&
  current.generation === binding.generation &&
  current.provider === binding.provider &&
  current.profileKey === binding.profileKey &&
  current.nativeConversationId === binding.nativeConversationId;

const attemptScope = (binding: RuntimeBinding, body: string) => {
  if (body.includes('\0')) {
    return deny('provider_unavailable');
  }
  if (
    binding.provider === 'codex' &&
    binding.profileKey === 'default' &&
    isCodexQueueThreadId(binding.nativeConversationId)
  ) {
    return CODEX_ATTEMPT_SCOPE;
  }
  if (
    binding.provider === 'claude' &&
    binding.profileKey === CLAUDE_PROJECT_PROFILE
  ) {
    return CLAUDE_PROJECT_ATTEMPT_SCOPE;
  }
  return deny('provider_unavailable');
};

export const createLocalCorrespondenceAuthority = (
  options: LocalCorrespondenceOptions
) => {
  const now = options.now ?? Date.now;
  return (envelope: HostedCorrespondenceEnvelope) => {
    if (!options.ingressEnabled()) {
      throw new Error('host_unavailable');
    }
    const { target } = envelope.receipt;
    if (
      envelope.tenantId !== options.host.tenantId ||
      target.hostId !== options.host.hostId ||
      target.hostIncarnation !== options.host.incarnation
    ) {
      return deny('authority_denied');
    }
    if (Date.parse(envelope.receipt.expiresAt) <= now()) {
      return deny('expired');
    }
    if (target.contractHash !== options.expectedContractHash) {
      return deny('contract_mismatch');
    }
    const senderId = options.resolveSender(envelope);
    if (!senderId) {
      return deny('authority_denied');
    }
    const sender = options.identity.resolveConversation({
      hostId: options.host.hostId,
      reference: senderId,
    });
    if (sender.isErr()) {
      return deny('authority_denied');
    }
    let binding: RuntimeBinding | null;
    try {
      binding = options.resolveTarget(envelope);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'directory_target_unavailable'
      ) {
        return deny('target_changed');
      }
      throw error;
    }
    if (
      !binding ||
      binding.conversationId !== target.id ||
      binding.generation !== target.bindingGeneration ||
      binding.hostId !== options.host.hostId ||
      binding.authority !== 'manage' ||
      binding.endedAt !== null
    ) {
      return deny('target_changed');
    }
    const current = options.identity.currentBinding(target.id).unwrap();
    if (!currentMatches(current, binding)) {
      return deny('target_changed');
    }
    if (options.identity.isConversationArchived(target.id)) {
      return deny('target_changed');
    }
    return {
      attemptScope: attemptScope(binding, envelope.receipt.body),
      binding,
      senderId: sender.value.id,
    };
  };
};
