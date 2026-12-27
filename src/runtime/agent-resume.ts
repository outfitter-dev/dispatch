import { ConflictError, Result } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import { readResumeStart, recordResumeStart } from './agent-restart-journal.js';
import { hasUnsettledLaunch } from './agent-restart-records.js';
import type { ResumeTarget } from './agent-restart-records.js';
import type { AgentRestartClient, Restartable } from './agent-restart-types.js';
import { recoverPendingLaunch } from './managed-launch-recovery.js';
import { launchManagedAgent } from './managed-launch.js';
import type { ManagedLaunchReceipt } from './managed-launch.js';
import type { OwnedWorkspace } from './rex-workspace.js';

export const RESTART_OPERATOR_REFERENCE = 'dispatch-update';
/** A request to Rex ends well within this time, so its outcome is then final. */
const RESUME_SETTLES_MS = 30_000;

/**
 * Resumes a stopped agent. A try that never learned its outcome is settled
 * first, so the session never runs twice.
 */
const resume = (
  identity: IdentityStore,
  { binding, candidate, target, worker }: Restartable,
  hostId: string,
  workspace: OwnedWorkspace,
  client: AgentRestartClient
): Result<ManagedLaunchReceipt, TrailsError> => {
  const database = identity.databaseConnection();
  const { agentId } = candidate;
  const { generation } = binding;
  const request = {
    canonicalConversationId: agentId,
    confirm: true,
    expectedGeneration: generation,
    hostId,
    nativeSessionId: target.nativeSessionId,
    operatorReference: RESTART_OPERATOR_REFERENCE,
    profileKey: target.profileKey,
    provider: target.provider,
    restart: true,
    ...(worker === null ? {} : { workerLaunchToken: worker.launchToken }),
    workspace,
  } as const;
  const keyPrefix = `restart:${agentId}:`;

  const unsettled = hasUnsettledLaunch(database, agentId, generation + 1);
  const startedAt = readResumeStart(database, agentId, generation);
  if (
    unsettled &&
    startedAt !== null &&
    client.now() - startedAt < RESUME_SETTLES_MS
  ) {
    return Result.err(
      new ConflictError(
        'another try to resume it began less than half a minute ago'
      )
    );
  }
  if (unsettled) {
    const recovered = recoverPendingLaunch(identity, request, {
      find: client.findLaunched,
      keyPrefix,
    });
    if (recovered.isErr()) {
      return recovered;
    }
    if (recovered.value !== null) {
      return Result.ok(recovered.value);
    }
  }

  const launch = (placement: ResumeTarget['placement']) => {
    recordResumeStart(database, agentId, generation, client.now());
    return launchManagedAgent(
      identity,
      {
        ...request,
        cwd: target.cwd,
        idempotencyKey: `${keyPrefix}g${generation}:${crypto.randomUUID()}`,
        ...(placement === undefined ? {} : { placement }),
      },
      client.launchClient(identity, workspace, worker)
    );
  };
  const first = launch(target.placement);
  // A floating launch needs an open window. Without one the agent still has to
  // come back, and nothing was created that could clash with a second try.
  return first.isErr() &&
    target.placement === 'float' &&
    !hasUnsettledLaunch(database, agentId, generation + 1)
    ? launch('detached')
    : first;
};

export const resumeAgent = (
  ...input: Parameters<typeof resume>
): ReturnType<typeof resume> => {
  try {
    return resume(...input);
  } catch (error) {
    return Result.err(internalError('Could not resume the agent', error));
  }
};
