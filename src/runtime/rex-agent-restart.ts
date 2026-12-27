import { Result, resource } from '@ontrails/core';

import { dailyHookFiles } from '../ingress/daily-hook-files.js';
import {
  canonicalHookSourceKey,
  importHookFile,
} from '../ingress/hook-file.js';
import type { IdentityStore } from '../store/identity/store.js';
import { createAttentionQueueStore } from '../tui/attention-queue.js';
import type {
  AgentAwaitingTrust,
  AgentRestartClient,
} from './agent-restart-types.js';
import { inspectTerminalScreen } from './output-visibility.js';
import { createRexActivityClient } from './rex-activity-client.js';
import { createRexAgentStopClient } from './rex-agent-stop.js';
import {
  isWaitingForTrust,
  resolveHookStateDir,
  resumedCodexWorker,
} from './rex-codex-start.js';
import { createRexLaunchSearch } from './rex-launch-search.js';
import {
  createRexManagedLaunchClient,
  isCanonicalDirectory,
} from './rex-managed-launch.js';

/**
 * A question without choices: the queue can open the pane, where the CLI asks,
 * but has no answer to send that would settle it.
 */
const reportWaitingForTrust = (
  identity: IdentityStore,
  agent: AgentAwaitingTrust
): void => {
  const [named] = identity.addresses(agent.agentId, 1);
  createAttentionQueueStore(identity).enqueue({
    agentId: agent.agentId,
    agentLabel: named?.address ?? agent.agentId,
    blockId: agent.blockId,
    context:
      'It was resumed on an updated CLI. Open its pane to review what the CLI asks to trust; the agent waits until then.',
    hostId: agent.hostId,
    id: `att_trust_${agent.agentId}_g${agent.generation}`,
    impact: 2,
    kind: 'question',
    provider: agent.provider,
    summary: `${agent.provider} asks for trust before it continues`,
    targetGeneration: agent.generation,
  });
};

export const createRexAgentRestartClient = (
  env: Readonly<Record<string, string | undefined>>
): AgentRestartClient => ({
  findLaunched: createRexLaunchSearch(),
  importHooks: (observations, hostId) => {
    for (const file of dailyHookFiles(resolveHookStateDir(env), new Date())) {
      for (const provider of ['codex', 'claude'] as const) {
        importHookFile(observations, {
          hostId,
          key: canonicalHookSourceKey(provider, file.path, file.day),
          path: file.path,
          profileKey: 'default',
          provider,
        });
      }
    }
  },
  launchBlocker: ({ cwd, provider }) => {
    if (Bun.which(provider) === null) {
      return `${provider} is not on PATH`;
    }
    return isCanonicalDirectory(cwd) ? null : `its folder ${cwd} is gone`;
  },
  launchClient: (identity, workspace, worker) =>
    createRexManagedLaunchClient(
      workspace.server,
      worker === null
        ? null
        : resumedCodexWorker(identity, {
            codexArgs: worker.codexArgs,
            hostId: workspace.hostId,
            launchToken: worker.launchToken,
          })
    ),
  liveStates: (workspace) => {
    try {
      const snapshot = createRexActivityClient(workspace).activity();
      return snapshot === null
        ? null
        : new Map(snapshot.agents.map((row) => [row.blockId, row.state]));
    } catch {
      return null;
    }
  },
  now: () => Date.now(),
  reportWaitingForTrust: (identity, agent) => {
    try {
      reportWaitingForTrust(identity, agent);
    } catch {
      // The result of the restart names the agent as well.
    }
  },
  sleep: (milliseconds) => Bun.sleep(milliseconds),
  stopClient: (server) => createRexAgentStopClient(server),
  waitsForTrust: (workspace, blockId) => {
    const screen = inspectTerminalScreen(workspace.server, blockId, {
      authorizedBlockIds: new Set([blockId]),
      expectedInstanceId: workspace.instanceId,
    });
    return screen.isOk() && isWaitingForTrust(screen.value.text);
  },
});

export const agentRestartResource = resource<AgentRestartClient>(
  'agent.restart',
  {
    create: (context) =>
      Result.ok(createRexAgentRestartClient(context.env ?? {})),
    // The mock reaches no Rex server, so tests never stop an agent.
    mock: () => ({
      findLaunched: () => ({ found: 'unclear', reason: 'no Rex server' }),
      importHooks: () => null,
      launchBlocker: () => null,
      launchClient: () => ({ launch: () => null, verify: () => false }),
      liveStates: () => null,
      now: () => Date.now(),
      reportWaitingForTrust: () => null,
      sleep: () => Promise.resolve(),
      stopClient: () => ({
        forceCloseBlock: () => false,
        inspectTarget: () => null,
        sendGracefulExit: () => ({ method: 'send_submit', sent: false }),
      }),
      waitsForTrust: () => false,
    }),
  }
);
