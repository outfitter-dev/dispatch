import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { createStationControl } from './station-control.js';

import {
  getClaudeProjectTarget,
  CLAUDE_PROJECT_PROFILE,
} from '../delivery/claude-project-targets.js';
import type { CoordinatorResolver } from '../delivery/claude-project.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { RuntimeBinding } from '../store/identity/types.js';
import { InboxStore } from '../store/inbox/store.js';
import { createStudioDirectorySource } from './directory-source.js';
import { hostIdentitySchema } from './host-auth.js';
import { startCorrespondenceHost } from './host-client.js';
import { createHostGateway } from './host-gateway.js';
import { assertLocalHostIdle, claimLocalHostOwner } from './host-owner.js';
import { createLocalCorrespondenceHost } from './local-correspondence.js';
import { createCorrespondenceNativeSubmit } from './native-correspondence-submit.js';

const identifier = z.string().min(1).max(256);
export const configuredHostSchema = z.strictObject({
  claudePath: z.string().min(1),
  codexPath: z.string().min(1).optional(),
  expectedContractHash: z.string().regex(/^[a-f0-9]{64}$/),
  gatewayOrigin: z.url(),
  host: hostIdentitySchema,
  senderMappings: z
    .array(
      z.strictObject({
        actorId: identifier,
        grantId: identifier,
        originConversationId: identifier,
        senderActorId: identifier,
        tenantId: identifier,
      })
    )
    .max(100),
});
const inspectThreadRoute = (
  identity: IdentityStore,
  binding: RuntimeBinding
): 'active' | 'relink_required' => {
  if (binding.provider === 'codex' && binding.profileKey === 'default') {
    return 'active';
  }
  if (
    binding.provider !== 'claude' ||
    binding.profileKey !== CLAUDE_PROJECT_PROFILE
  ) {
    return 'relink_required';
  }
  const result = getClaudeProjectTarget(identity, binding.conversationId);
  if (result.isErr()) {
    return 'relink_required';
  }
  const target = result.value;
  return target.state === 'active' &&
    target.role === 'thread' &&
    target.hostId === binding.hostId &&
    target.bindingGeneration === binding.generation &&
    target.nativeSessionId === binding.nativeConversationId
    ? 'active'
    : 'relink_required';
};

/** Studio and staging launch this same composition against explicit operator-owned enrollment. */
export const startConfiguredCorrespondenceHost = async (options: {
  configuration: z.infer<typeof configuredHostSchema>;
  control: Database;
  identity: IdentityStore;
  /** Set for one start after the gateway was restored. See {@link startCorrespondenceHost}. */
  replay?: boolean;
  signal?: AbortSignal;
  token: string;
  inspectRoute?: (binding: RuntimeBinding) => 'active' | 'relink_required';
  resolveCoordinator?: CoordinatorResolver;
}) => {
  const configuration = configuredHostSchema.parse(options.configuration);
  const { host } = configuration;
  const { identity } = options;
  const gateway = createHostGateway({
    hostId: host.hostId,
    origin: configuration.gatewayOrigin,
    token: options.token,
  });
  const control = createStationControl(options.control, configuration);
  assertLocalHostIdle(identity.databaseConnection(), host);
  const run = await control.begin(identity.databaseConnection());
  const ingressEnabled = () => !options.signal?.aborted && run.enabled();
  let releaseOwner: (() => void) | undefined;
  try {
    releaseOwner = claimLocalHostOwner(identity.databaseConnection(), host);
    const inbox = new InboxStore(identity);
    const directory = createStudioDirectorySource(
      identity,
      { contractHash: configuration.expectedContractHash, ...host },
      options.inspectRoute ??
        ((binding) => inspectThreadRoute(identity, binding))
    );
    const submit = createCorrespondenceNativeSubmit({
      claudePath: configuration.claudePath,
      codexPath: configuration.codexPath,
      hostId: host.hostId,
      identity,
      inbox,
      resolveCoordinator: options.resolveCoordinator,
    });
    const local = createLocalCorrespondenceHost({
      expectedContractHash: configuration.expectedContractHash,
      gateway,
      host,
      identity,
      inbox,
      ingressEnabled,
      resolveSender(envelope) {
        const mappings = configuration.senderMappings.filter(
          (mapping) =>
            mapping.tenantId === envelope.tenantId &&
            mapping.grantId === envelope.grantId &&
            mapping.actorId === envelope.actorId &&
            mapping.originConversationId ===
              envelope.receipt.originConversationId
        );
        return mappings.length === 1
          ? (mappings[0]?.senderActorId ?? null)
          : null;
      },
      resolveTarget(envelope) {
        const { target } = envelope.receipt;
        return directory.resolveLocalTarget(
          {
            actorId: envelope.actorId,
            grantId: envelope.grantId,
            tenantId: envelope.tenantId,
          },
          target.id,
          target.bindingGeneration,
          target.routeFingerprint
        );
      },
      submit,
    });
    let stopped = false;
    // A lost answer must retry the same snapshot, never step over a stale sequence.
    let pending: ReturnType<typeof directory.publish> | undefined;
    let directoryState = 'unavailable';
    const publish = async () => {
      directoryState = 'publishing';
      try {
        // An exact retry may have been accepted before a long outage. Its ACK
        // cannot refresh the routes that should be visible before replay.
        if (pending) {
          await gateway.publishDirectory(pending);
        }
        pending = directory.publish(Date.now());
        await gateway.publishDirectory(pending);
        pending = undefined;
        directoryState = 'current';
      } catch (error) {
        directoryState = 'unavailable';
        throw error;
      }
    };
    const client = startCorrespondenceHost({
      gateway,
      ingressEnabled,
      local,
      publish,
      replay: options.replay,
    });
    // Wait for one handshake or refusal before reporting startup.
    await client.initial;
    return {
      directory,
      inspect: local.inspect,
      status: () => ({
        ...client.status(),
        ...control.status(),
        directory:
          client.status().state === 'connected'
            ? directoryState
            : 'unavailable',
        hostId: host.hostId,
      }),
      async stop() {
        if (stopped) {
          return;
        }
        stopped = true;
        try {
          await client.stop();
        } finally {
          releaseOwner?.();
        }
        await run.finish();
      },
    };
  } catch (error) {
    releaseOwner?.();
    // A writer appearing between preflight and acquisition cannot be sealed over.
    assertLocalHostIdle(identity.databaseConnection(), host);
    await run.finish();
    throw error;
  }
};
