import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { HumanDraftWaitGuard } from '../src/daemon/draft-wait.js';
import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import type { DispatchLifecycleEvent } from '../src/daemon/worker-daemon.js';
import { appendHookRecord } from '../src/hooks/capture.js';
import {
  emitHookOscForCapture,
  formatOsc7501Sequence,
  formatOsc7577ClearSequence,
} from '../src/hooks/osc-emit.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const CODEX_UUID_1 = '018f1f04-95d1-7b31-b90f-fdfb913ad911';
const CODEX_UUID_2 = '018f1f04-95d1-7b31-b90f-fdfb913ad912';
const REX_AVAILABLE = Bun.which('rex') !== null;

/** Lua has one empty table, so Rex prints an empty list as `{}`. */
const recordsOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value : [];

describe('Worker daemon, completion_seq, draft wait, and OSC emission', () => {
  test('separates done vs idle via monotonic completion_seq and explicit focus seen marking', () => {
    let nowIso = '2026-12-09T01:00:00.000Z';
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity, {
      clock: () => nowIso,
    });
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const nativeKey = {
        hostId: host.id,
        nativeConversationId: CODEX_UUID_1,
        profileKey: 'default',
        provider: 'codex' as const,
      };

      // 1. SessionStart -> idle (startup NEVER triggers done)
      const started = observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-09T01:00:00.000Z',
            hook_event_name: 'SessionStart',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey,
        })
        .unwrap();
      const convId = started.conversationId ?? '';
      const afterStart = observations.getProjection(convId).unwrap();
      expect(afterStart.completion).toEqual({
        completionSeq: 0,
        lastSeenCompletionSeq: 0,
        state: 'idle',
      });

      // 2. Duplicate Stop without active work -> still idle, completionSeq stays 0
      nowIso = '2026-12-09T01:00:01.000Z';
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'Stop',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey,
        })
        .unwrap();
      expect(observations.getProjection(convId).unwrap().completion).toEqual({
        completionSeq: 0,
        lastSeenCompletionSeq: 0,
        state: 'idle',
      });

      // 3. UserPromptSubmit -> working; then Stop -> done (completionSeq = 1)
      nowIso = '2026-12-09T01:00:02.000Z';
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'UserPromptSubmit',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey,
        })
        .unwrap();
      expect(observations.getProjection(convId).unwrap().completion.state).toBe(
        'working'
      );

      nowIso = '2026-12-09T01:00:03.000Z';
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'Stop',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey,
        })
        .unwrap();

      // Passive reads do NOT clear done.
      const passive1 = observations.getProjection(convId).unwrap();
      const [passive2] = observations.listProjections().unwrap();
      expect(passive1.completion).toEqual({
        completionSeq: 1,
        lastSeenCompletionSeq: 0,
        state: 'done',
      });
      expect(passive2?.completion.state).toBe('done');

      // 4. Explicit focus marks seen -> idle
      const seen = observations.markConversationSeen(convId).unwrap();
      expect(seen.completion).toEqual({
        completionSeq: 1,
        lastSeenCompletionSeq: 1,
        state: 'idle',
      });

      // 5. SessionStart on resume does NOT trigger done
      nowIso = '2026-12-09T01:00:04.000Z';
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'SessionStart',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey,
        })
        .unwrap();
      expect(observations.getProjection(convId).unwrap().completion).toEqual({
        completionSeq: 1,
        lastSeenCompletionSeq: 1,
        state: 'idle',
      });
    } finally {
      identity.close();
    }
  });

  test('tails daily hook JSONL files, emits lifecycle events, honors draft-wait guard, and auto-delivers idempotently', async () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-hooks-'));
    const identity = openIdentityStore(':memory:').unwrap();
    let nowMs = Date.parse('2026-12-09T02:00:00.000Z');
    const observations = new ObservationStore(identity, {
      clock: () => new Date(nowMs).toISOString(),
    });
    const inbox = new InboxStore(identity);

    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const worker = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: CODEX_UUID_1,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      const coordinator = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: CODEX_UUID_2,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();

      authorizeAgent(identity, {
        canonicalConversationId: worker.canonicalConversationId,
        confirm: true,
        expectedGeneration: 0,
        hostId: host.id,
        nativeSessionId: CODEX_UUID_1,
        operatorReference: 'test-operator',
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'block:attached-1',
        rexInstanceId: 'inst-1',
        rexServer: 'unix:///tmp/test-rex.sock',
        rexSessionId: 'session:1',
      }).unwrap();

      let currentScreenTail = 'codex> draft in progress';
      const deliveredPrompts: { message: string; threadId: string }[] = [];
      const emittedEvents: DispatchLifecycleEvent[] = [];

      const daemon = startWorkerDaemon({
        approvedSenderActorIds: new Set([coordinator.canonicalConversationId]),
        clock: () => new Date(nowMs),
        codexPath: process.execPath,
        draftQuietWindowMs: 1500,
        hookStateDir: hookDir,
        hostId: host.id,
        identity,
        inbox,
        observations,
        onLifecycleEvent: (event) => {
          emittedEvents.push(event);
        },
        pollIntervalMs: 0,
        screenProbe: () => ({
          attached: true,
          screenTail: currentScreenTail,
        }),
        startRexEventStream: false,
        submitCodexQueue: (input) => {
          deliveredPrompts.push({
            message: input.message,
            threadId: input.threadId,
          });
          return Promise.resolve(
            Trails.Result.ok({
              queueId: 'codex-queue-1',
              status: 'accepted_pending' as const,
              threadId: input.threadId,
            })
          );
        },
      });

      // Write hook captures into today's daily file.
      appendHookRecord(
        hookDir,
        {
          captured_at: '2026-12-09T02:00:00.000Z',
          hook_event_name: 'SessionStart',
          schema_version: 1,
          session_id: CODEX_UUID_1,
          source: 'codex',
        },
        new Date(nowMs)
      );
      appendHookRecord(
        hookDir,
        {
          captured_at: '2026-12-09T02:00:01.000Z',
          hook_event_name: 'UserPromptSubmit',
          schema_version: 1,
          session_id: CODEX_UUID_1,
          source: 'codex',
        },
        new Date(nowMs)
      );
      appendHookRecord(
        hookDir,
        {
          captured_at: '2026-12-09T02:00:02.000Z',
          hook_event_name: 'Stop',
          schema_version: 1,
          session_id: CODEX_UUID_1,
          source: 'codex',
        },
        new Date(nowMs)
      );

      // Queue a request_delivery message while human is actively typing.
      inbox
        .send({
          activation: 'request_delivery',
          body: 'Please run the migration check',
          hostId: host.id,
          idempotencyKey: 'auto-deliver-1',
          recipientReference: worker.canonicalConversationId,
          senderActorId: coordinator.canonicalConversationId,
        })
        .unwrap();

      // First sample of an attached pane conservatively starts one quiet window
      // even without manually seeding operator activity.
      const tick1 = await daemon.runTick();
      expect(tick1.hookObservationsIngested).toBe(3);
      expect(tick1.deferredByDraftWait).toBe(1);
      expect(tick1.autoDelivered).toBe(0);
      expect(deliveredPrompts).toHaveLength(0);
      expect(emittedEvents.map((entry) => entry.kind)).toEqual([
        'session.started',
        'session.working',
        'session.turn_stopped',
      ]);
      expect(
        observations.getProjection(worker.canonicalConversationId).unwrap()
          .completion.state
      ).toBe('done');

      // Screen mutates again at +500ms -> still deferred.
      nowMs += 500;
      currentScreenTail = 'codex> draft in progress still typing';
      const tick2 = await daemon.runTick();
      expect(tick2.deferredByDraftWait).toBe(1);
      expect(tick2.autoDelivered).toBe(0);

      // Quiet window elapses (+1600ms without changes) -> delivers automatically!
      nowMs += 1600;
      const tick3 = await daemon.runTick();
      expect(tick3.deferredByDraftWait).toBe(0);
      expect(tick3.autoDelivered).toBe(1);
      expect(deliveredPrompts).toHaveLength(1);
      expect(deliveredPrompts[0]?.threadId).toBe(CODEX_UUID_1);
      expect(deliveredPrompts[0]?.message).toContain(
        'Please run the migration check'
      );

      // Next tick is idempotent: no duplicate delivery.
      const tick4 = await daemon.runTick();
      expect(tick4.autoDelivered).toBe(0);
      expect(deliveredPrompts).toHaveLength(1);

      // Unapproved actor message is held back from automatic delivery.
      const unapprovedActor = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad999',
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      inbox
        .send({
          activation: 'request_delivery',
          body: 'Unapproved peer request',
          hostId: host.id,
          idempotencyKey: 'auto-deliver-unapproved',
          recipientReference: worker.canonicalConversationId,
          senderActorId: unapprovedActor.canonicalConversationId,
        })
        .unwrap();
      const tick5 = await daemon.runTick();
      expect(tick5.autoDelivered).toBe(0);
      expect(deliveredPrompts).toHaveLength(1);

      // A rejected hosted attempt stays with the host's grant-aware recovery owner.
      const hosted = inbox
        .send({
          activation: 'request_delivery',
          body: 'Hosted request',
          hostId: host.id,
          idempotencyKey: 'hosted-message',
          recipientReference: worker.canonicalConversationId,
          senderActorId: coordinator.canonicalConversationId,
        })
        .unwrap();
      const hostedAttempt = inbox
        .reserveAttempt({
          idempotencyKey: 'hosted-attempt',
          messageId: hosted.id,
          scope: 'codex-native-queue',
        })
        .unwrap();
      inbox.beginSubmission(hostedAttempt.id).unwrap();
      inbox
        .recordRejected({
          attemptId: hostedAttempt.id,
          provenance: { kind: 'native_tool', reference: 'test:rejected' },
        })
        .unwrap();
      const database = identity.databaseConnection();
      database.run(
        'CREATE TABLE hosted_local_correspondence(admission TEXT NOT NULL) STRICT'
      );
      database.run(
        'INSERT INTO hosted_local_correspondence(admission) VALUES (?)',
        [
          JSON.stringify({
            localMessageId: hosted.id,
            reference: 'mapped',
            state: 'admitted',
          }),
        ]
      );
      const hostedTick = await daemon.runTick();
      expect(hostedTick.autoDelivered).toBe(0);
      expect(deliveredPrompts).toHaveLength(1);
      expect(inbox.listAttempts(hosted.id).unwrap()).toHaveLength(1);

      // Informational Claude notification (agent_completed) does NOT mark blocked.
      const claudeWorker = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad988',
        profileKey: 'default',
        provider: 'claude',
      }).unwrap();
      nowMs += 1000;
      appendHookRecord(
        hookDir,
        {
          captured_at: new Date(nowMs).toISOString(),
          hook_event_name: 'SessionStart',
          schema_version: 1,
          session_id: '018f1f04-95d1-7b31-b90f-fdfb913ad988',
          source: 'claude',
        },
        new Date(nowMs)
      );
      appendHookRecord(
        hookDir,
        {
          captured_at: new Date(nowMs + 100).toISOString(),
          hook_event_name: 'Notification',
          notification_type: 'agent_completed',
          schema_version: 1,
          session_id: '018f1f04-95d1-7b31-b90f-fdfb913ad988',
          source: 'claude',
        },
        new Date(nowMs)
      );
      nowMs += 200;
      await daemon.runTick();
      expect(
        observations
          .getProjection(claudeWorker.canonicalConversationId)
          .unwrap().completion.state
      ).toBe('idle');
      expect(emittedEvents.some((e) => e.kind === 'session.blocked')).toBe(
        false
      );

      // A force-archived recipient keeps its binding, but its pending
      // messages leave the delivery scan instead of being retried each tick.
      inbox
        .send({
          activation: 'request_delivery',
          body: 'Queued before archive',
          hostId: host.id,
          idempotencyKey: 'auto-deliver-archived',
          recipientReference: worker.canonicalConversationId,
          senderActorId: coordinator.canonicalConversationId,
        })
        .unwrap();
      identity
        .archiveConversation({ conversationId: worker.canonicalConversationId })
        .unwrap();
      currentScreenTail = 'codex> typing after archive';
      const archivedTick = await daemon.runTick();
      expect(archivedTick.autoDelivered).toBe(0);
      expect(archivedTick.deferredByDraftWait).toBe(0);
      expect(archivedTick.probeFailures).toBe(0);

      await daemon.stop();
    } finally {
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    }
  });

  test('HumanDraftWaitGuard caps deferral at maxDeferMs and bypasses detached blocks', () => {
    const guard = new HumanDraftWaitGuard({
      maxDeferMs: 3000,
      quietWindowMs: 1500,
    });
    expect(
      guard.evaluate({ attached: false, blockId: 'block:1', nowMs: 1000 })
    ).toEqual({ allow: true, reason: 'not_attached', retryAfterMs: 0 });

    guard.recordOperatorActivity('block:1', 1000);
    expect(
      guard.evaluate({ attached: true, blockId: 'block:1', nowMs: 2000 }).allow
    ).toBe(false);
    // Continuous updates hit maxDeferMs at 4000ms.
    guard.recordOperatorActivity('block:1', 3500);
    expect(
      guard.evaluate({ attached: true, blockId: 'block:1', nowMs: 4000 })
    ).toEqual({ allow: true, reason: 'max_defer_elapsed', retryAfterMs: 0 });
  });

  test('emits OSC 7501 status transitions and authenticated OSC 7577 resume records', () => {
    const written: string[] = [];
    const token = 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4';
    const emitted = emitHookOscForCapture(
      {
        cwd: '/tmp/work',
        hook_event_name: 'SessionStart',
        session_id: CODEX_UUID_1,
        source: 'codex',
      },
      {
        env: {
          DISPATCH_EMIT_OSC: '1',
          DISPATCH_EMIT_OSC7577: '1',
          OSC7577_TOKEN: token,
        },
        pid: 4242,
        timeSec: 1_795_543_200,
        writer: (seq) => {
          written.push(seq);
        },
      }
    );
    expect(emitted).toHaveLength(2);
    expect(written[0]).toBe('\u001B]7501;state=idle:app=codex\u001B\\');
    expect(written[1]).toContain('7577;pid=4242:time=1795543200:argv=');
    expect(written[1]).toContain(':mac=');

    // Native OSC opt-out suppresses emission.
    const suppressed = emitHookOscForCapture(
      {
        hook_event_name: 'Stop',
        session_id: CODEX_UUID_1,
        source: 'codex',
      },
      {
        env: { DISPATCH_EMIT_OSC: '1', DISPATCH_NATIVE_OSC: '1' },
        writer: () => {
          throw new Error('Should not emit when provider emits natively');
        },
      }
    );
    expect(suppressed).toEqual([]);

    const cleared = formatOsc7577ClearSequence({
      pid: 4242,
      timeSec: 1_795_543_210,
      token,
    });
    expect(cleared).toContain('7577;pid=4242:time=1795543210:clear=1:mac=');
  });

  test.skipIf(!REX_AVAILABLE)(
    'isolated radio-test integration: Rex 1.0.1 parses emitted OSC 7501 and OSC 7577 sequences live',
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-osc-live-'));
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'rex-state');
      const endpoint = `unix://${socketPath}`;
      const proc = Bun.spawn(
        [
          'rex',
          'server',
          'run',
          '--listen',
          endpoint,
          '--state-dir',
          stateDir,
          '--config',
          '/dev/null',
        ],
        { stderr: 'ignore', stdout: 'ignore' }
      );
      const identity = openIdentityStore(':memory:').unwrap();
      try {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (await Bun.file(socketPath).exists()) {
            break;
          }
          await setTimeout(25);
        }
        const workspace = ensureRexWorkspace(
          identity,
          {
            name: 'local',
            server: endpoint,
            sessionLabel: 'radio-test',
          },
          createRexWorkspaceClient(endpoint)
        ).unwrap();

        const invoke = createRexInvoker(endpoint);
        const osc7501 = formatOsc7501Sequence({
          app: 'codex',
          kind: 'permission',
          state: 'blocked',
        });
        const emitScript = `
          const { formatOsc7577Sequence } = await import(${JSON.stringify(join(process.cwd(), 'src/hooks/osc-emit.ts'))});
          process.stdout.write(${JSON.stringify(osc7501)});
          const token = process.env.OSC7577_TOKEN;
          if (token) {
            const seq = formatOsc7577Sequence({
              argv: ['codex', 'resume', ${JSON.stringify(CODEX_UUID_1)}],
              cwd: '/tmp',
              pid: process.pid,
              token,
            });
            if (seq) process.stdout.write(seq);
          }
          await new Promise((resolve) => setTimeout(resolve, 15000));
        `;

        const created = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          local res, err = rex.call("session.new_block", {
            session_id = rex.args.sid,
            flavor = "com.superlogical.terminal.shell",
            label = "radio-test-osc",
            options = {
              command = { ${JSON.stringify(process.execPath)}, "-e", rex.args.code },
              login = false,
              shell = "none",
              exit = { on_completion = true },
            },
          })
          if err then error(tostring(err)) end
          return res
          `,
          '--args',
          JSON.stringify({ code: emitScript, sid: workspace.sessionId }),
          '--json',
        ]) as { block_id: string };

        let observedStatus: Record<string, unknown> | null = null;
        let observedResume: Record<string, unknown> | null = null;
        const waitDeadline = Date.now() + 5000;
        while (Date.now() < waitDeadline) {
          const snapshot = invoke([
            'do',
            '-e',
            `
            rex.call("session.attach", { session_id = rex.args.sid })
            local st = rex.call("com.superlogical.terminal.program_status", {
              session_id = rex.args.sid,
              block_id = rex.args.bid,
            })
            local rr = rex.call("com.superlogical.terminal.program_resume_records", {
              session_id = rex.args.sid,
              block_id = rex.args.bid,
            })
            return { status = st, resume = rr }
            `,
            '--args',
            JSON.stringify({ bid: created.block_id, sid: workspace.sessionId }),
            '--json',
          ]) as {
            resume?: { records?: unknown };
            status?: { records?: unknown };
          };
          const [statusRec] = recordsOf(snapshot.status?.records);
          const [resumeRec] = recordsOf(snapshot.resume?.records);
          if (statusRec?.state === 'blocked' && resumeRec !== undefined) {
            observedStatus = statusRec;
            observedResume = resumeRec;
            break;
          }
          await setTimeout(75);
        }

        expect(observedStatus).toMatchObject({
          app: 'codex',
          kind: 'permission',
          state: 'blocked',
        });
        expect(observedResume).toMatchObject({
          command: ['codex', 'resume', CODEX_UUID_1],
          cwd: '/tmp',
        });
      } finally {
        identity.close();
        try {
          proc.kill('SIGTERM');
        } catch {
          // Already stopped.
        }
        await Promise.race([proc.exited, setTimeout(3000)]);
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    20_000
  );
});
