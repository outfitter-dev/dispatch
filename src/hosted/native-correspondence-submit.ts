import type { Result, TrailsError } from '@ontrails/core';
import type { DeliveryAttempt } from '../store/inbox/types.js';
import type { HostedProviderReceipt } from './correspondence-types.js';
import {
  deliverClaudeProjectMessage,
  CLAUDE_PROJECT_ATTEMPT_SCOPE,
} from '../delivery/claude-project.js';
import type { CoordinatorResolver } from '../delivery/claude-project.js';
import { CLAUDE_PROJECT_PROFILE } from '../delivery/claude-project-targets.js';
import { deliverCodexMessage, CODEX_ATTEMPT_SCOPE } from '../delivery/codex.js';
import { submitClaudeProject } from '../providers/claude-project.js';
import { submitCodexQueue } from '../providers/codex-queue.js';
import type { InboxStore } from '../store/inbox/store.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { LocalCorrespondenceOptions } from './local-correspondence-types.js';

/** Only the two fixed existing-thread adapters are reachable from hosted text. */
export const createCorrespondenceNativeSubmit =
  (options: {
    claudePath: string;
    codexPath?: string;
    hostId: string;
    identity: IdentityStore;
    inbox: InboxStore;
    resolveCoordinator?: CoordinatorResolver;
  }): LocalCorrespondenceOptions['submit'] =>
  async (input) => {
    const message = options.inbox.getMessage(input.localMessageId).unwrap();
    const common = {
      idempotencyKey: input.idempotencyKey,
      inbox: options.inbox,
      localHostId: options.hostId,
      messageId: message.id,
    };
    let result: Result<DeliveryAttempt, TrailsError>;
    if (
      message.recipientProvider === 'codex' &&
      message.recipientProfileKey === 'default' &&
      input.attemptScope === CODEX_ATTEMPT_SCOPE
    ) {
      result = await deliverCodexMessage({
        ...common,
        codexPath: options.codexPath,
        submit: async (request) => {
          await input.assertCurrent();
          return submitCodexQueue(request);
        },
      });
    } else if (
      message.recipientProvider === 'claude' &&
      message.recipientProfileKey === CLAUDE_PROJECT_PROFILE &&
      input.attemptScope === CLAUDE_PROJECT_ATTEMPT_SCOPE
    ) {
      result = await deliverClaudeProjectMessage({
        ...common,
        claudePath: options.claudePath,
        identity: options.identity,
        resolveCoordinator: options.resolveCoordinator,
        submit: async (request) => {
          await input.assertCurrent();
          return submitClaudeProject(request);
        },
      });
    } else {
      throw new Error('native_delivery_unsupported');
    }
    if (result.isErr()) {
      throw new Error('native_delivery_unavailable');
    }
    const attempt = result.value;
    let state: HostedProviderReceipt['state'] = 'unknown';
    if (attempt.status === 'accepted_pending') {
      state = 'accepted';
    } else if (attempt.status === 'rejected') {
      state = 'rejected';
    }
    return { localMessageId: message.id, receiptReference: attempt.id, state };
  };
