import { describe, expect, test } from 'bun:test';

import { ConflictError, createTrailContext, run } from '@ontrails/core';

import { pendingDeliveryPageSql } from '../src/daemon/pending-delivery.js';
import { registerAgent } from '../src/admin/store.js';
import { app } from '../src/app.js';
import { localOperatorPermit } from '../src/permits.js';
import type {
  AgentAwaitingTrust,
  AgentRestartClient,
} from '../src/runtime/agent-restart-types.js';
import type { StartedWorker } from '../src/runtime/agent-restart-records.js';
import { countUnresolvedInboxItems } from '../src/runtime/agent-stop.js';
import type { AgentActivity } from '../src/runtime/agent-turn.js';
import {
  resolveActorByLaunchToken,
  startColdCodexAgent,
} from '../src/runtime/codex-start.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import type { LaunchSearch } from '../src/runtime/managed-launch-recovery.js';
import type { ManagedLaunchClient } from '../src/runtime/managed-launch.js';
import { agentRestartResource } from '../src/runtime/rex-agent-restart.js';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { cliVersionsResource } from '../src/versions/inventory.js';
import { cliUpdaterResource } from '../src/versions/updater.js';
import {
  codexThreadId,
  ensureTestWorkspace,
  registerTestAgent,
} from './worker-daemon-fixture.js';

interface Block {
  activity: AgentActivity;
  open: boolean;
  pid: number;
  screen: string;
}

const OLD = '1.0.0';
const NEW = '1.1.0';

/** Dispatch with agents in a Rex server that exists only in this test. */
const setup = () => {
  const identity = openIdentityStore(':memory:').unwrap();
  const workspace = ensureTestWorkspace(identity);
  const { hostId } = workspace;
  const blocks = new Map<string, Block>();
  const launches: { placement: string; sessionId: string }[] = [];
  const workers: (StartedWorker | null)[] = [];
  const attention: AgentAwaitingTrust[] = [];
  const world = {
    clock: 0,
    ignoresExit: false,
    launchBlocker: null as string | null,
    losesExitAnswer: false,
    losesLaunchAnswer: false,
    onSleep: () => {},
    refusesFloat: false,
    refusesLaunch: false,
    screen: '',
    search: { found: 'nothing' } as LaunchSearch,
  };
  const exits: string[] = [];
  const openBlock = (activity: AgentActivity) => {
    const blockId = `block:agent-${blocks.size + 1}`;
    const pid = 1001 + blocks.size;
    blocks.set(blockId, { activity, open: true, pid, screen: world.screen });
    return {
      blockId,
      processGeneration: `process-${blockId}`,
      processPid: pid,
      windowId: `window:${blocks.size}`,
    };
  };
  const launchClient = (cliVersion: string): ManagedLaunchClient => ({
    launch: ({ nativeSessionId, placement = 'detached' }) => {
      launches.push({ placement, sessionId: nativeSessionId });
      if (
        world.refusesLaunch ||
        (world.refusesFloat && placement === 'float')
      ) {
        return null;
      }
      const runtime = openBlock('idle');
      if (world.losesLaunchAnswer) {
        world.search = { found: 'process', runtime };
        throw new Error('Rex disconnected');
      }
      return { ...runtime, cliVersion };
    },
    verify: () => true,
  });
  const client: AgentRestartClient = {
    findLaunched: () => world.search,
    importHooks: () => {},
    launchBlocker: () => world.launchBlocker,
    launchClient: (_identity, _workspace, worker) => {
      workers.push(worker);
      return launchClient(NEW);
    },
    liveStates: () =>
      new Map([...blocks].map(([id, { activity }]) => [id, activity])),
    now: () => world.clock,
    reportWaitingForTrust: (_identity, agent) => {
      attention.push(agent);
    },
    sleep: (milliseconds) => {
      world.clock += milliseconds;
      world.onSleep();
      return Promise.resolve();
    },
    stopClient: () => ({
      forceCloseBlock: () => {
        throw new Error('a restart never closes a block by force');
      },
      inspectTarget: ({ blockId }) => {
        const open = blocks.get(blockId)?.open === true;
        return {
          blockId,
          found: open,
          instanceId: workspace.instanceId,
          processExited: !open,
          processGeneration: `process-${blockId}`,
          processPid: blocks.get(blockId)?.pid ?? null,
          sessionId: workspace.sessionId,
        };
      },
      sendGracefulExit: ({ blockId }) => {
        exits.push(blockId);
        const block = blocks.get(blockId);
        if (block !== undefined && !world.ignoresExit) {
          block.open = false;
        }
        return { method: 'send_submit', sent: !world.losesExitAnswer };
      },
    }),
    waitsForTrust: (_workspace, blockId) =>
      blocks.get(blockId)?.screen.includes('trust') === true,
  };
  const launchAgent = (
    activity: AgentActivity,
    placement: 'detached' | 'float' = 'detached'
  ) => {
    const nativeSessionId = codexThreadId();
    const agent = registerAgent(identity, {
      hostId,
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
    const { runtime } = launchManagedAgent(
      identity,
      {
        ...agent,
        confirm: true,
        cwd: '/tmp/work',
        expectedGeneration: 0,
        idempotencyKey: nativeSessionId,
        operatorReference: 'test:launch',
        placement,
        workspace,
      },
      launchClient(OLD)
    ).unwrap();
    const block = blocks.get(runtime.blockId);
    if (block !== undefined) {
      block.activity = activity;
    }
    launches.length = 0;
    return {
      block,
      blockId: runtime.blockId,
      id: agent.canonicalConversationId,
      nativeSessionId,
    };
  };
  const update = (
    input: Readonly<Record<string, unknown>> = {},
    options: Readonly<{
      dryRun?: boolean;
      env?: Readonly<Record<string, string>>;
    }> = {}
  ) =>
    run(
      app,
      'system.update',
      { confirm: true, restartOutdated: true, target: 'codex', ...input },
      {
        ctx: createTrailContext({
          dryRun: options.dryRun,
          env: options.env ?? {},
          permit: localOperatorPermit('test'),
        }),
        resources: {
          [agentRestartResource.id]: client,
          [cliUpdaterResource.id]: {
            inspect: () => Promise.reject(new Error('codex is current')),
            realPathOf: (path: string) => path,
            run: () => Promise.reject(new Error('codex is current')),
          },
          [cliVersionsResource.id]: {
            installed: () => Promise.reject(new Error('not used')),
            report: () =>
              Promise.resolve([
                {
                  cli: 'codex',
                  installedVersion: NEW,
                  latestCheckedAt: null,
                  latestVersion: NEW,
                  path: '/bin/codex',
                  provenance: 'standalone',
                  updateAvailable: false,
                },
              ]),
          },
          [identityStoreResource.id]: identity,
        },
      }
    );
  const send = (agentId: string, name = 'message') =>
    new InboxStore(identity)
      .send({
        activation: 'request_delivery',
        body: 'hello',
        hostId,
        idempotencyKey: `${name}-${agentId}`,
        recipientReference: agentId,
        senderActorId: registerTestAgent(identity, hostId).id,
      })
      .unwrap();
  const binding = (agentId: string) =>
    identity.currentBinding(agentId).unwrap();
  return {
    attention,
    binding,
    blocks,
    exits,
    identity,
    launchAgent,
    launches,
    openBlock,
    send,
    update,
    workers,
    workspace,
    world,
  };
};

describe('dispatch update --restart-outdated (DIS-173)', () => {
  test('resumes the same session as the next generation and keeps its inbox', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      f.send(agent.id);
      expect(f.binding(agent.id)).toMatchObject({
        generation: 1,
        launchedCliVersion: OLD,
      });
      const result = await f.update();
      expect(result.unwrap()).toMatchObject({
        outdatedSessions: [],
        restarts: [
          {
            agentId: agent.id,
            generation: 2,
            launchedVersion: NEW,
            outcome: 'restarted',
            waitingForTrust: false,
          },
        ],
      });
      expect(f.launches).toEqual([
        { placement: 'detached', sessionId: agent.nativeSessionId },
      ]);
      expect(f.blocks.get(agent.blockId)?.open).toBe(false);
      expect(f.binding(agent.id)).toMatchObject({
        endedAt: null,
        generation: 2,
        launchedCliVersion: NEW,
        nativeConversationId: agent.nativeSessionId,
      });
      expect(
        countUnresolvedInboxItems(f.identity.databaseConnection(), agent.id)
      ).toBe(1);
    } finally {
      f.identity.close();
    }
  });

  test('resumes an agent that exits before Rex confirms the exit', async () => {
    const f = setup();
    try {
      f.launchAgent('idle');
      f.world.losesExitAnswer = true;
      const result = await f.update();
      expect(result.unwrap()).toMatchObject({
        restarts: [{ generation: 2, outcome: 'restarted' }],
      });
    } finally {
      f.identity.close();
    }
  });

  test('previews what each agent is doing and what waits in its inbox', async () => {
    const f = setup();
    try {
      const busy = f.launchAgent('working');
      f.send(busy.id);
      for (const [input, options] of [
        [{ confirm: false }, {}],
        [{ confirm: true }, { dryRun: true }],
      ] as const) {
        const shown = await f.update(input, options);
        expect(shown.unwrap()).toMatchObject({
          applied: false,
          outdatedSessions: [
            {
              activity: 'working',
              agentId: busy.id,
              installedVersion: NEW,
              launchedVersion: OLD,
              unresolvedInboxItems: 1,
            },
          ],
          restarts: [{ agentId: busy.id, outcome: 'planned' }],
        });
      }
      expect(f.launches).toEqual([]);
      expect(f.binding(busy.id)?.generation).toBe(1);
    } finally {
      f.identity.close();
    }
  });

  test('restarts nothing unless asked', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      const result = await f.update({ restartOutdated: false });
      expect(result.unwrap()).toMatchObject({
        outdatedSessions: [{ activity: 'idle', agentId: agent.id }],
        restarts: [],
      });
      expect(f.binding(agent.id)?.generation).toBe(1);
    } finally {
      f.identity.close();
    }
  });

  test('waits for the end of a turn', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('working');
      let sleeps = 0;
      f.world.onSleep = () => {
        sleeps += 1;
        if (sleeps === 5) {
          expect(agent.block?.open).toBe(true);
          if (agent.block !== undefined) {
            agent.block.activity = 'done';
          }
        }
      };
      const result = await f.update();
      expect(result.unwrap()).toMatchObject({
        restarts: [{ agentId: agent.id, generation: 2, outcome: 'restarted' }],
      });
    } finally {
      f.identity.close();
    }
  });

  test('believes a recent hook that a turn runs, even when Rex shows idle', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      const observe = (hookEventName: string, seconds: number) =>
        new ObservationStore(f.identity)
          .recordNativeObservation({
            envelope: {
              captured_at: new Date(Date.now() + seconds * 1000).toISOString(),
              hook_event_name: hookEventName,
              schema_version: 1,
              session_id: agent.nativeSessionId,
              source: 'codex',
            },
            nativeKey: {
              hostId: f.workspace.hostId,
              nativeConversationId: agent.nativeSessionId,
              profileKey: 'default',
              provider: 'codex',
            },
          })
          .unwrap();
      observe('UserPromptSubmit', -2);
      const held = await f.update({ restartWaitSeconds: 0 });
      expect(held.unwrap()).toMatchObject({
        outdatedSessions: [{ activity: 'working' }],
        restarts: [{ outcome: 'deferred' }],
      });
      observe('Stop', -1);
      const ended = await f.update({ restartWaitSeconds: 0 });
      expect(ended.unwrap()).toMatchObject({
        restarts: [{ generation: 2, outcome: 'restarted' }],
      });
    } finally {
      f.identity.close();
    }
  });

  test('leaves an agent alone that stays busy, and still restarts the others', async () => {
    const f = setup();
    try {
      const busy = f.launchAgent('blocked');
      const unclear = f.launchAgent('unknown');
      const idle = f.launchAgent('idle');
      const result = await f.update({ restartWaitSeconds: 30 });
      const { restarts } = result.unwrap() as {
        restarts: readonly { agentId: string; outcome: string }[];
      };
      expect(
        Object.fromEntries(
          restarts.map(({ agentId, outcome }) => [agentId, outcome])
        )
      ).toEqual({
        [busy.id]: 'deferred',
        [idle.id]: 'restarted',
        [unclear.id]: 'deferred',
      });
      expect(f.world.clock).toBe(30_000);
      expect(busy.block?.open).toBe(true);
      expect(f.binding(busy.id)?.generation).toBe(1);
    } finally {
      f.identity.close();
    }
  });

  test('never stops the agent that runs the command', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      const result = await f.update(
        {},
        { env: { CODEX_THREAD_ID: agent.nativeSessionId } }
      );
      expect(result.unwrap()).toMatchObject({
        restarts: [{ outcome: 'skipped', reason: 'it runs this command' }],
      });
      expect(agent.block?.open).toBe(true);
    } finally {
      f.identity.close();
    }
  });

  test('stops nothing that could not start again', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      f.world.launchBlocker = 'codex is not on PATH';
      const result = await f.update();
      expect(result.unwrap()).toMatchObject({
        restarts: [{ outcome: 'skipped', reason: 'codex is not on PATH' }],
      });
      expect(agent.block?.open).toBe(true);
    } finally {
      f.identity.close();
    }
  });

  test('fails when a stopped agent is not resumed, and resumes it on the next run', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      f.world.refusesLaunch = true;
      const failed = await f.update();
      // The command line hides the message of an internal error.
      expect(failed.isErr() && failed.error).toBeInstanceOf(ConflictError);
      expect(failed.isErr() && failed.error.message).toContain(
        `${agent.id}: it is stopped and was not resumed`
      );
      expect(f.binding(agent.id)?.endedAt).not.toBeNull();

      f.world.refusesLaunch = false;
      const again = await f.update();
      expect(again.unwrap()).toMatchObject({
        restarts: [{ agentId: agent.id, generation: 2, outcome: 'restarted' }],
      });
      const settled = await f.update();
      expect(settled.unwrap()).toMatchObject({ restarts: [] });
    } finally {
      f.identity.close();
    }
  });

  test('comes back without a window when no window can hold its float', async () => {
    const f = setup();
    try {
      f.launchAgent('idle', 'float');
      f.world.refusesFloat = true;
      const result = await f.update();
      expect(result.unwrap()).toMatchObject({
        restarts: [{ outcome: 'restarted' }],
      });
      expect(f.launches.map(({ placement }) => placement)).toEqual([
        'float',
        'detached',
      ]);
    } finally {
      f.identity.close();
    }
  });

  test('brings an agent to attention that waits for trust', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      f.world.screen = 'Hooks need review: trust them?';
      const result = await f.update();
      expect(result.unwrap()).toMatchObject({
        restarts: [{ outcome: 'restarted', waitingForTrust: true }],
      });
      expect(f.attention).toEqual([
        {
          agentId: agent.id,
          blockId: f.binding(agent.id)?.rexBlockId ?? '',
          generation: 2,
          hostId: f.workspace.hostId,
          provider: 'codex',
        },
      ]);
    } finally {
      f.identity.close();
    }
  });

  test('resumes a worker with its own tools, under the parent it had', async () => {
    const f = setup();
    try {
      const parent = f.launchAgent('working');
      const nativeSessionId = codexThreadId();
      const start = async (mode: 'interactive' | 'oneshot') => {
        const spawned = f.openBlock('idle');
        const started = await startColdCodexAgent(
          f.identity,
          {
            codexArgs: ['--model', 'example'],
            confirm: true,
            cwd: '/tmp/work',
            hostId: f.workspace.hostId,
            idempotencyKey: `start-${mode}`,
            initialPrompt: 'Begin.',
            mode,
            operatorReference: 'test:start',
            parentConversationId: parent.id,
            placement: 'detached',
            readinessTimeoutMs: 500,
            workspace: f.workspace,
          },
          {
            deliverPrompt: () => Promise.resolve(true),
            spawnColdCodex: () => ({
              ...spawned,
              cliVersion: OLD,
              layerId: null,
              placement: 'detached',
            }),
            waitForReadiness: () =>
              Promise.resolve({
                nativeSessionId:
                  mode === 'interactive' ? nativeSessionId : codexThreadId(),
                source: 'hook_session_start',
              }),
          }
        );
        return started.unwrap();
      };
      const worker = await start('interactive');
      const single = await start('oneshot');
      const result = await f.update({ restartWaitSeconds: 0 });
      const { restarts } = result.unwrap() as {
        restarts: readonly { agentId: string; outcome: string }[];
      };
      expect(
        Object.fromEntries(
          restarts.map(({ agentId, outcome }) => [agentId, outcome])
        )
      ).toEqual({
        [String(single.canonicalConversationId)]: 'skipped',
        [String(worker.canonicalConversationId)]: 'restarted',
        [parent.id]: 'deferred',
      });
      expect(f.workers).toEqual([
        {
          codexArgs: ['--model', 'example'],
          launchToken: worker.launchToken,
          mode: 'interactive',
        },
      ]);
      // The actor tools of the resumed worker act for the new generation.
      expect(
        resolveActorByLaunchToken(f.identity, worker.launchToken)
      ).toMatchObject({
        actorId: worker.canonicalConversationId,
        generation: 2,
      });
      // The start still answers with what it started.
      const replayed = await start('interactive');
      expect(replayed).toMatchObject({
        blockId: worker.blockId,
        created: false,
        generation: 1,
        processPid: worker.processPid,
      });
    } finally {
      f.identity.close();
    }
  });

  test('settles an exit that nobody saw complete, without a second one', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      f.world.ignoresExit = true;
      f.world.losesExitAnswer = true;
      const lost = await f.update();
      expect(lost.isErr()).toBe(true);
      const held = await f.update();
      expect(held.isErr() && held.error.message).toContain('still runs');
      expect(f.exits).toEqual([agent.blockId]);
      expect(f.launches).toEqual([]);
      expect(f.binding(agent.id)?.endedAt).toBeNull();

      if (agent.block !== undefined) {
        agent.block.open = false;
      }
      const again = await f.update();
      expect(again.unwrap()).toMatchObject({
        restarts: [{ agentId: agent.id, generation: 2, outcome: 'restarted' }],
      });
      expect(f.exits).toEqual([agent.blockId]);
    } finally {
      f.identity.close();
    }
  });

  test('asks an agent to exit once when two runs overlap', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      const results = await Promise.all([f.update(), f.update()]);
      expect(f.exits).toEqual([agent.blockId]);
      expect(f.launches).toHaveLength(1);
      expect(results.map((result) => result.unwrap())).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            restarts: [
              expect.objectContaining({
                outcome: 'skipped',
                reason: 'another run is restarting it',
              }),
            ],
          }),
          expect.objectContaining({
            restarts: [expect.objectContaining({ outcome: 'restarted' })],
          }),
        ])
      );
    } finally {
      f.identity.close();
    }
  });

  test('sends nothing to a pane whose process has changed', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      if (agent.block !== undefined) {
        agent.block.pid = 9999;
      }
      const result = await f.update();
      expect(result.unwrap()).toMatchObject({
        restarts: [{ agentId: agent.id, outcome: 'skipped' }],
      });
      expect(f.exits).toEqual([]);
    } finally {
      f.identity.close();
    }
  });

  test('takes over a resumed agent when the answer of Rex was lost', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      f.world.losesLaunchAnswer = true;
      const lost = await f.update();
      expect(lost.isErr()).toBe(true);
      expect(f.launches).toHaveLength(1);

      const early = await f.update();
      expect(early.isErr() && early.error.message).toContain(
        'less than half a minute ago'
      );
      f.world.clock += 30_000;
      const again = await f.update();
      expect(again.unwrap()).toMatchObject({
        restarts: [
          {
            agentId: agent.id,
            blockId: 'block:agent-2',
            generation: 2,
            outcome: 'restarted',
          },
        ],
      });
      expect(f.launches).toHaveLength(1);
    } finally {
      f.identity.close();
    }
  });

  test('launches again only when the lost try left no process', async () => {
    const f = setup();
    try {
      f.launchAgent('idle');
      f.world.losesLaunchAnswer = true;
      const lost = await f.update();
      expect(lost.isErr()).toBe(true);
      f.world.losesLaunchAnswer = false;
      f.world.clock += 30_000;

      f.world.search = { found: 'unclear', reason: 'Rex is busy' };
      const held = await f.update();
      expect(held.isErr() && held.error.message).toContain('Rex is busy');
      expect(f.launches).toHaveLength(1);

      f.world.search = { found: 'nothing' };
      const again = await f.update();
      expect(again.unwrap()).toMatchObject({
        restarts: [{ generation: 2, outcome: 'restarted' }],
      });
      expect(f.launches).toHaveLength(2);
    } finally {
      f.identity.close();
    }
  });

  test('restarts no more waiting agents after the wait, while it watches others', async () => {
    const f = setup();
    try {
      const busy = f.launchAgent('working');
      const idle = f.launchAgent('idle');
      f.world.onSleep = () => {
        if (busy.block !== undefined) {
          busy.block.activity = 'done';
        }
      };
      const result = await f.update({ restartWaitSeconds: 0 });
      const { restarts } = result.unwrap() as {
        restarts: readonly { agentId: string; outcome: string }[];
      };
      expect(
        restarts.map(({ agentId, outcome }) => [agentId, outcome])
      ).toEqual(
        expect.arrayContaining([
          [busy.id, 'deferred'],
          [idle.id, 'restarted'],
        ])
      );
      expect(f.world.clock).toBeGreaterThan(0);
      expect(busy.block?.open).toBe(true);
    } finally {
      f.identity.close();
    }
  });

  test('hands requests that were never submitted to the resumed agent', async () => {
    const f = setup();
    try {
      const agent = f.launchAgent('idle');
      const inbox = new InboxStore(f.identity);
      const waiting = f.send(agent.id, 'waiting');
      const reserved = f.send(agent.id, 'reserved');
      const submitted = f.send(agent.id, 'submitted');
      const reserve = (messageId: string) =>
        inbox.reserveAttempt({
          idempotencyKey: `daemon-auto:${messageId}`,
          messageId,
          scope: 'codex-native-queue',
        });
      const early = reserve(reserved.id).unwrap();
      inbox.beginSubmission(reserve(submitted.id).unwrap().id).unwrap();

      const updated = await f.update();
      expect(updated.isOk()).toBe(true);

      const candidates = f.identity
        .databaseConnection()
        .query<{ id: string }, [string, string, string]>(
          pendingDeliveryPageSql({ excludeHostedOwned: false, pageSize: 10 })
        )
        .all(f.workspace.hostId, '', '');
      expect(candidates.map(({ id }) => id).toSorted()).toEqual(
        [waiting.id, reserved.id].toSorted()
      );
      expect(reserve(waiting.id).unwrap()).toMatchObject({
        bindingGeneration: 2,
        status: 'reserved',
      });
      expect(inbox.beginSubmission(early.id).unwrap()).toMatchObject({
        bindingGeneration: 2,
        status: 'submitting',
      });
      expect(inbox.getMessage(submitted.id).unwrap()).toMatchObject({
        recipientBindingGeneration: 1,
      });
    } finally {
      f.identity.close();
    }
  });
});
