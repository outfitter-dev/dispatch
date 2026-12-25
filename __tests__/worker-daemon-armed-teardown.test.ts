import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import type { DispatchLifecycleEvent } from '../src/daemon/worker-daemon.js';
import type { AgentStopClient } from '../src/runtime/agent-stop.js';
import {
  getArmedTeardown,
  stopManagedAgent,
} from '../src/runtime/agent-stop.js';
import { createRexAgentStopClient } from '../src/runtime/rex-agent-stop.js';
import { parseRexCapabilities } from '../src/runtime/rex-capabilities.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { launchOwnedChild, TEST_REX_SERVER } from './worker-daemon-fixture.js';

type ExitBehaviour = 'exits' | 'ignores-exit';

/**
 * A managed worker in the middle of a turn with a teardown armed for the end
 * of that turn, and a stand-in Rex stop client that counts what it is asked.
 */
const setup = async (
  behaviour: ExitBehaviour = 'exits',
  clientKind: 'rex-cli' | 'stand-in' = 'stand-in',
  sendSubmit = true
) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-arm-'));
  const identity = openIdentityStore(join(stateDir, 'identity.db')).unwrap();
  const observations = new ObservationStore(identity);
  const world = launchOwnedChild(identity);
  const conversationId = world.child.canonicalConversationId;
  const nativeConversationId = world.child.nativeSessionId;
  const record = (hookEventName: string): void => {
    observations
      .recordNativeObservation({
        envelope: {
          captured_at: new Date().toISOString(),
          hook_event_name: hookEventName,
          schema_version: 1,
          session_id: nativeConversationId,
          source: 'codex',
        },
        nativeKey: {
          hostId: world.hostId,
          nativeConversationId,
          profileKey: 'default',
          provider: 'codex',
        },
      })
      .unwrap();
  };
  let exitsSent = 0;
  let exited = false;
  let failInspections = 0;
  let failCapabilityProbes = 0;
  let beforeInspection: (() => void) | null = null;
  /** Exit codes of the next Rex commands; null is a command that timed out. */
  const answers: (number | null)[] = [];
  const commands: ('enter' | 'text')[] = [];
  const events: DispatchLifecycleEvent[] = [];
  const standIn: AgentStopClient = {
    forceCloseBlock: () => true,
    inspectTarget: () => {
      beforeInspection?.();
      beforeInspection = null;
      if (failInspections > 0) {
        failInspections -= 1;
        throw new Error('Rex command did not complete successfully');
      }
      return {
        blockId: 'block:child',
        found: !exited,
        instanceId: 'instance-one',
        processExited: exited,
        processGeneration: 'generation-1',
        processPid: exited ? null : 123,
        sessionId: exited ? null : 'session:owned',
      };
    },
    sendGracefulExit: () => {
      exitsSent += 1;
      exited = behaviour === 'exits';
      return { method: 'send_submit', sent: true };
    },
  };
  // The real Rex stop client over a stand-in Rex: it reads what Rex supports
  // before it sends, and that read can fail.
  const rexCli = createRexAgentStopClient(TEST_REX_SERVER, {
    discoverCapabilities: () => {
      if (failCapabilityProbes > 0) {
        failCapabilityProbes -= 1;
        throw new Error('Rex command did not complete successfully');
      }
      return parseRexCapabilities(
        TEST_REX_SERVER,
        {},
        { instance_id: 'instance-one' },
        { sendSubmit }
      );
    },
    invoke: () => ({
      block_id: 'block:child',
      found: !exited,
      instance_id: 'instance-one',
      process_exited: exited,
      process_pid: exited ? null : 123,
      session_id: exited ? null : 'session:owned',
      status: exited ? 'absent' : 'present',
    }),
    readStartTime: () => 'generation-1',
    runCli: (args) => {
      commands.push(args.includes('send-key') ? 'enter' : 'text');
      const status = answers.length > 0 ? (answers.shift() ?? null) : 0;
      if (status === 0) {
        exitsSent += 1;
        exited = behaviour === 'exits';
      }
      return { status };
    },
  });
  const client = clientKind === 'rex-cli' ? rexCli : standIn;
  record('UserPromptSubmit');
  const arm = async (): Promise<void> => {
    const armed = await stopManagedAgent(
      identity,
      {
        armAtTurnEnd: true,
        confirm: true,
        conversationId,
        expectedBlockId: 'block:child',
        expectedInstanceId: 'instance-one',
        expectedProcessGeneration: 'generation-1',
        expectedProcessPid: 123,
        expectedSessionId: 'session:owned',
        gracefulTimeoutMs: 100,
        hostId: world.hostId,
        operatorReference: 'test-operator',
      },
      client,
      observations
    );
    expect(armed.unwrap().action).toBe('armed');
  };
  await arm();
  let clockOffsetMs = 0;
  const startDaemon = () =>
    startWorkerDaemon({
      clock: () => new Date(Date.now() + clockOffsetMs),
      hookStateDir: join(stateDir, 'hooks'),
      hostId: world.hostId,
      identity,
      observations,
      onLifecycleEvent: (event) => {
        events.push(event);
      },
      pollIntervalMs: 0,
      startRexEventStream: false,
      stopClient: client,
    });
  return {
    advanceClock: (ms: number): void => {
      clockOffsetMs += ms;
    },
    answerNextCommands: (...statuses: (number | null)[]): void => {
      answers.push(...statuses);
    },
    arm,
    /** The reports that an armed stop was given up. */
    blockedReports: (): DispatchLifecycleEvent[] =>
      events.filter((event) => event.detail.trigger === 'armed_stop_refused'),
    /** Another process records its own send just before this one would. */
    claimSendElsewhereBeforeNextInspection: (): void => {
      beforeInspection = () => {
        identity
          .databaseConnection()
          .run(
            'UPDATE managed_teardown_arms SET triggered_at = ? WHERE conversation_id = ?',
            [new Date().toISOString(), conversationId]
          );
      };
    },
    close: (): void => {
      identity.close();
      rmSync(stateDir, { force: true, recursive: true });
    },
    commands,
    exitsSent: (): number => exitsSent,
    failNextCapabilityProbe: (): void => {
      failCapabilityProbes = 1;
    },
    failNextInspection: (): void => {
      failInspections = 1;
    },
    parentNotices: world.parentNotices,
    record,
    startDaemon,
    stillArmed: (): boolean =>
      getArmedTeardown(identity, conversationId) !== null,
  };
};

describe('Worker daemon armed teardown', () => {
  test('retries after a failed Rex inspection at the turn boundary', async () => {
    const fixture = await setup();
    try {
      const daemon = fixture.startDaemon();
      fixture.record('Stop');
      fixture.failNextInspection();
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(0);
      expect(fixture.stillArmed()).toBe(true);

      // Not retried on the very next tick: a failing Rex is given time.
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(0);

      fixture.advanceClock(5000);
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);
      expect(fixture.stillArmed()).toBe(false);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('a daemon that starts after the turn ended runs the armed teardown', async () => {
    const fixture = await setup();
    try {
      // An earlier daemon saw the turn end and stopped before acting on it.
      const earlier = fixture.startDaemon();
      await earlier.stop();
      fixture.record('Stop');
      const interrupted = fixture.startDaemon();
      fixture.failNextInspection();
      await interrupted.runTick();
      await interrupted.stop();
      expect(fixture.exitsSent()).toBe(0);

      const daemon = fixture.startDaemon();
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);
      expect(fixture.stillArmed()).toBe(false);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('leaves a worker alone while its turn is still running', async () => {
    const fixture = await setup();
    try {
      const daemon = fixture.startDaemon();
      await daemon.runTick();
      fixture.advanceClock(120_000);
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(0);
      expect(fixture.stillArmed()).toBe(true);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('does not send the exit again when the first one was not confirmed', async () => {
    const fixture = await setup('ignores-exit');
    try {
      const daemon = fixture.startDaemon();
      fixture.record('Stop');
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);
      expect(fixture.stillArmed()).toBe(true);

      fixture.advanceClock(120_000);
      await daemon.runTick();
      fixture.advanceClock(120_000);
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('does not send the exit again when a later turn end arrives unconfirmed', async () => {
    const fixture = await setup('ignores-exit');
    try {
      const daemon = fixture.startDaemon();
      fixture.record('Stop');
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);

      // A turn end that is processed after the exit went out.
      fixture.record('Stop');
      await daemon.runTick();
      fixture.advanceClock(120_000);
      fixture.record('Stop');
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);
      expect(fixture.stillArmed()).toBe(true);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('sends nothing when another process recorded its send first', async () => {
    const fixture = await setup('ignores-exit');
    try {
      const daemon = fixture.startDaemon();
      fixture.record('Stop');
      fixture.claimSendElsewhereBeforeNextInspection();
      await daemon.runTick();
      fixture.advanceClock(120_000);
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(0);
      expect(fixture.stillArmed()).toBe(true);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('retries when Rex could not be asked what it supports before the exit', async () => {
    const fixture = await setup('exits', 'rex-cli');
    try {
      const daemon = fixture.startDaemon();
      fixture.record('Stop');
      fixture.failNextCapabilityProbe();
      await daemon.runTick();
      // Nothing was handed to Rex, so no send is recorded.
      expect(fixture.exitsSent()).toBe(0);
      expect(fixture.stillArmed()).toBe(true);

      fixture.advanceClock(5000);
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);
      expect(fixture.stillArmed()).toBe(false);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('sends again after Rex refused the exit', async () => {
    const fixture = await setup('exits', 'rex-cli');
    try {
      const daemon = fixture.startDaemon();
      fixture.record('Stop');
      fixture.answerNextCommands(1);
      await daemon.runTick();
      expect(fixture.commands).toEqual(['text']);
      expect(fixture.stillArmed()).toBe(true);

      fixture.advanceClock(5000);
      await daemon.runTick();
      expect(fixture.commands).toEqual(['text', 'text']);
      expect(fixture.exitsSent()).toBe(1);
      expect(fixture.stillArmed()).toBe(false);
      expect(fixture.blockedReports()).toHaveLength(0);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test('gives up after five refusals, across restarts, and reports it once', async () => {
    const fixture = await setup('exits', 'rex-cli');
    try {
      fixture.answerNextCommands(1, 1, 1, 1, 1);
      fixture.record('Stop');
      for (let run = 0; run < 8; run += 1) {
        const daemon = fixture.startDaemon();
        await daemon.runTick();
        fixture.advanceClock(120_000);
        fixture.record('Stop');
        await daemon.runTick();
        await daemon.stop();
      }
      expect(fixture.commands).toHaveLength(5);
      expect(fixture.exitsSent()).toBe(0);
      expect(fixture.stillArmed()).toBe(true);
      const reports = fixture.blockedReports();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        blockId: 'block:child',
        detail: { refusals: 5 },
        kind: 'session.blocked',
      });
      expect(fixture.parentNotices()).toBe(1);

      // The operator arms the stop again: it starts over.
      fixture.record('UserPromptSubmit');
      await fixture.arm();
      const daemon = fixture.startDaemon();
      fixture.record('Stop');
      await daemon.runTick();
      expect(fixture.exitsSent()).toBe(1);
      expect(fixture.stillArmed()).toBe(false);
      await daemon.stop();
    } finally {
      fixture.close();
    }
  });

  test.each([
    ['a send that timed out', true, [null], ['text']],
    ['a text step that timed out', false, [null], ['text']],
    ['a refused Enter after the text', false, [0, 1], ['text', 'enter']],
  ] as const)(
    'never repeats %s',
    async (_name, sendSubmit, statuses, commands) => {
      const fixture = await setup('ignores-exit', 'rex-cli', sendSubmit);
      try {
        const daemon = fixture.startDaemon();
        fixture.record('Stop');
        fixture.answerNextCommands(...statuses);
        await daemon.runTick();
        for (let tick = 0; tick < 3; tick += 1) {
          fixture.advanceClock(120_000);
          fixture.record('Stop');
          await daemon.runTick();
        }
        expect(fixture.commands).toEqual([...commands]);
        expect(fixture.stillArmed()).toBe(true);
        await daemon.stop();
      } finally {
        fixture.close();
      }
    }
  );
});
