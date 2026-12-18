import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import { appendHookRecord } from '../src/hooks/capture.js';
import {
  checkSessionTombstone,
  evaluateUserPromptTombstone,
  getArmedTeardown,
  stopManagedAgent,
} from '../src/runtime/agent-stop.js';
import type { AgentStopClient } from '../src/runtime/agent-stop.js';
import { createRexAgentStopClient } from '../src/runtime/rex-agent-stop.js';
import { createRexBlockLifecycleClient } from '../src/runtime/rex-block-lifecycle.js';
import { parseRexCapabilities } from '../src/runtime/rex-capabilities.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { recordWorkerOwnership } from '../src/runtime/worker-ownership.js';
import { ActorService } from '../src/services/actor.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const CODEX_UUID_1 = '018f1f04-95d1-7b31-b90f-fdfb913ad921';
const CODEX_UUID_2 = '018f1f04-95d1-7b31-b90f-fdfb913ad922';
const CODEX_UUID_3 = '018f1f04-95d1-7b31-b90f-fdfb913ad923';
const REX_AVAILABLE = Bun.which('rex') !== null;

const bindWorker = (
  identity: ReturnType<typeof openIdentityStore> extends { unwrap(): infer T }
    ? T
    : never,
  hostId: string,
  nativeSessionId: string,
  blockId: string,
  instanceId = 'inst-1',
  sessionId = 'session:main'
) => {
  const registered = registerAgent(identity, {
    hostId,
    nativeSessionId,
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  authorizeAgent(identity, {
    canonicalConversationId: registered.canonicalConversationId,
    confirm: true,
    expectedGeneration: 0,
    hostId,
    nativeSessionId,
    operatorReference: 'operator-test',
    profileKey: 'default',
    provider: 'codex',
    rexBlockId: blockId,
    rexInstanceId: instanceId,
    rexServer: 'unix:///tmp/rex.sock',
    rexSessionId: sessionId,
  }).unwrap();
  return registered.canonicalConversationId;
};

describe('Managed agent teardown (runtime.agent.stop)', () => {
  test('verifies exact instance, block, PID, and process generation before stopping', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');

      let exitSent = false;
      const client: AgentStopClient = {
        forceCloseBlock: () => true,
        inspectTarget: () => ({
          blockId: 'block:w1',
          found: true,
          instanceId: 'inst-1',
          processExited: false,
          processGeneration: 'gen-live-2',
          processPid: 9999,
          sessionId: 'session:main',
        }),
        sendGracefulExit: () => {
          exitSent = true;
          return { method: 'send_and_enter', sent: true };
        },
      };

      const mismatch = await stopManagedAgent(
        identity,
        {
          confirm: true,
          conversationId: convId,
          expectedBlockId: 'block:w1',
          expectedInstanceId: 'inst-1',
          expectedProcessGeneration: 'gen-stale-1',
          expectedProcessPid: 9999,
          expectedSessionId: 'session:main',
          hostId: host.id,
          operatorReference: 'op-1',
        },
        client
      );
      expect(mismatch.isErr()).toBe(true);
      expect(exitSent).toBe(false);
    } finally {
      identity.close();
    }
  });

  test('revokes the bound actor credential when teardown ends the binding', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');
      const binding = identity.currentBinding(convId).unwrap();
      if (binding === null) {
        throw new Error('expected a managed binding');
      }
      const actor = {
        actorId: convId,
        generation: binding.generation,
        nativeConversationId: binding.nativeConversationId,
        profileKey: binding.profileKey,
        provider: binding.provider,
      };
      const actors = new ActorService(identity);
      expect(actors.authorizeBoundActor(actor).isOk()).toBe(true);

      let closed = false;
      const client: AgentStopClient = {
        forceCloseBlock: () => {
          closed = true;
          return true;
        },
        inspectTarget: () => ({
          blockId: 'block:w1',
          found: !closed,
          instanceId: 'inst-1',
          processExited: closed,
          processGeneration: 'gen-live-1',
          processPid: 4242,
          sessionId: 'session:main',
          status: closed ? 'absent' : 'present',
        }),
        sendGracefulExit: () => ({ method: 'send_and_enter', sent: true }),
      };

      const stopped = await stopManagedAgent(
        identity,
        {
          confirm: true,
          conversationId: convId,
          expectedBlockId: 'block:w1',
          expectedInstanceId: 'inst-1',
          expectedProcessGeneration: 'gen-live-1',
          expectedProcessPid: 4242,
          expectedSessionId: 'session:main',
          force: true,
          gracefulTimeoutMs: 50,
          hostId: host.id,
          operatorReference: 'op-revoke',
        },
        client
      );
      expect(stopped.isOk()).toBe(true);
      expect(stopped.unwrap().tombstoned).toBe(true);

      const denied = actors.authorizeBoundActor(actor);
      expect(denied.isErr()).toBe(true);
      expect(denied.isErr() && denied.error.message).toBe(
        'Actor binding is stale or unauthorized'
      );
    } finally {
      identity.close();
    }
  });

  test('arms turn-boundary teardown when mid-turn, executes on Stop hook, and tombstones UserPromptSubmit', async () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-stop-arm-'));
    const identity = openIdentityStore(':memory:').unwrap();
    const now = new Date('2026-12-09T03:00:00.000Z');
    const observations = new ObservationStore(identity, {
      clock: () => now.toISOString(),
    });
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');

      // Put worker in active turn.
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-09T03:00:00.000Z',
            hook_event_name: 'UserPromptSubmit',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey: {
            hostId: host.id,
            nativeConversationId: CODEX_UUID_1,
            profileKey: 'default',
            provider: 'codex',
          },
        })
        .unwrap();

      let exited = false;
      const client: AgentStopClient = {
        forceCloseBlock: () => {
          exited = true;
          return true;
        },
        inspectTarget: () => ({
          blockId: 'block:w1',
          found: !exited,
          instanceId: 'inst-1',
          processExited: exited,
          processGeneration: 'gen-1',
          processPid: 1234,
          sessionId: 'session:main',
        }),
        sendGracefulExit: () => {
          exited = true;
          return { method: 'send_submit', sent: true };
        },
      };

      // Without armAtTurnEnd -> refused cleanly.
      const refused = await stopManagedAgent(
        identity,
        {
          confirm: true,
          conversationId: convId,
          expectedBlockId: 'block:w1',
          expectedInstanceId: 'inst-1',
          expectedProcessGeneration: 'gen-1',
          expectedProcessPid: 1234,
          expectedSessionId: 'session:main',
          hostId: host.id,
          operatorReference: 'op-1',
        },
        client,
        observations
      );
      expect(refused.isErr()).toBe(true);
      expect(exited).toBe(false);

      // With armAtTurnEnd: true -> armed without interrupting active turn.
      const armed = await stopManagedAgent(
        identity,
        {
          armAtTurnEnd: true,
          confirm: true,
          conversationId: convId,
          expectedBlockId: 'block:w1',
          expectedInstanceId: 'inst-1',
          expectedProcessGeneration: 'gen-1',
          expectedProcessPid: 1234,
          expectedSessionId: 'session:main',
          hostId: host.id,
          operatorReference: 'op-1',
        },
        client,
        observations
      );
      expect(armed.isOk()).toBe(true);
      expect(armed.unwrap().action).toBe('armed');
      expect(getArmedTeardown(identity, convId)).not.toBeNull();
      expect(exited).toBe(false);

      // Worker daemon receives Stop hook and executes armed teardown cleanly.
      const daemon = startWorkerDaemon({
        clock: () => now,
        hookStateDir: hookDir,
        hostId: host.id,
        identity,
        observations,
        pollIntervalMs: 0,
        startRexEventStream: false,
        stopClient: client,
      });
      appendHookRecord(
        hookDir,
        {
          captured_at: '2026-12-09T03:00:01.000Z',
          hook_event_name: 'Stop',
          schema_version: 1,
          session_id: CODEX_UUID_1,
          source: 'codex',
        },
        now
      );
      await daemon.runTick();
      await daemon.stop();

      expect(exited).toBe(true);
      expect(getArmedTeardown(identity, convId)).toBeNull();
      expect(
        checkSessionTombstone(identity, 'codex', CODEX_UUID_1)
      ).not.toBeNull();

      // Subsequent UserPromptSubmit on tombstoned pane is refused.
      const verdict = evaluateUserPromptTombstone(identity, {
        hookEventName: 'UserPromptSubmit',
        nativeSessionId: CODEX_UUID_1,
        provider: 'codex',
      });
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.hookOutput.continue).toBe(false);
        expect(verdict.hookOutput.stopReason).toContain('parked/retired');
      }
    } finally {
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    }
  });

  test('supports --force termination, stops non-outliving children only, and preserves conversation/inbox history', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const inbox = new InboxStore(identity);
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const parentId = bindWorker(
        identity,
        host.id,
        CODEX_UUID_1,
        'block:parent'
      );
      const childOwnedId = bindWorker(
        identity,
        host.id,
        CODEX_UUID_2,
        'block:child-owned'
      );
      const childOutliveId = bindWorker(
        identity,
        host.id,
        CODEX_UUID_3,
        'block:child-outlive'
      );

      recordWorkerOwnership(identity, {
        childConversationId: childOwnedId,
        hostId: host.id,
        outliveParent: false,
        parentConversationId: parentId,
      }).unwrap();
      recordWorkerOwnership(identity, {
        childConversationId: childOutliveId,
        hostId: host.id,
        outliveParent: true,
        parentConversationId: parentId,
      }).unwrap();

      // Add an unresolved inbox message to parent (blocks graceful, bypassed by --force).
      const msg = inbox
        .send({
          activation: 'request_delivery',
          body: 'Unacknowledged task',
          hostId: host.id,
          idempotencyKey: 'force-msg-1',
          recipientReference: parentId,
          senderActorId: childOwnedId,
        })
        .unwrap();

      const alive = new Set([
        'block:parent',
        'block:child-owned',
        'block:child-outlive',
      ]);
      const client: AgentStopClient = {
        forceCloseBlock: ({ blockId }) => {
          alive.delete(blockId);
          return true;
        },
        inspectTarget: ({ blockId }) => ({
          blockId,
          found: alive.has(blockId),
          instanceId: 'inst-1',
          processExited: !alive.has(blockId),
          processGeneration: 'gen-1',
          processPid: 5555,
          sessionId: 'session:main',
        }),
        sendGracefulExit: () => ({ method: 'send_and_enter', sent: true }),
      };

      // Graceful fails because of unresolved inbox item.
      const gracefulBlocked = await stopManagedAgent(
        identity,
        {
          confirm: true,
          conversationId: parentId,
          expectedBlockId: 'block:parent',
          expectedInstanceId: 'inst-1',
          expectedProcessGeneration: 'gen-1',
          expectedProcessPid: 5555,
          expectedSessionId: 'session:main',
          hostId: host.id,
          operatorReference: 'op-1',
        },
        client
      );
      expect(gracefulBlocked.isErr()).toBe(true);

      // Explicit --force succeeds, closes parent & non-outliving child, keeps outlive child!
      const forced = await stopManagedAgent(
        identity,
        {
          confirm: true,
          conversationId: parentId,
          expectedBlockId: 'block:parent',
          expectedInstanceId: 'inst-1',
          expectedProcessGeneration: 'gen-1',
          expectedProcessPid: 5555,
          expectedSessionId: 'session:main',
          force: true,
          hostId: host.id,
          operatorReference: 'op-1',
        },
        client
      );
      const receipt = forced.unwrap();
      expect(receipt.action).toBe('forced');
      expect(receipt.exitMethod).toBe('force_close');
      expect(receipt.confirmedAbsent).toBe(true);
      expect(receipt.historyPreserved).toBe(true);
      expect(alive.has('block:parent')).toBe(false);
      expect(alive.has('block:child-owned')).toBe(false);
      expect(alive.has('block:child-outlive')).toBe(true);

      // Conversation and inbox history remain intact!
      expect(identity.getConversation(parentId).isOk()).toBe(true);
      expect(inbox.getMessage(msg.id).unwrap().body).toBe(
        'Unacknowledged task'
      );
    } finally {
      identity.close();
    }
  });

  test('gates rex send --submit vs send + send-key enter on help.all capabilities', () => {
    const calls: (readonly string[])[] = [];
    const caps102 = parseRexCapabilities(
      'unix:///tmp/rex.sock',
      { methods: [{ name: 'target.resolve' }] },
      { instance_id: 'inst-1', rex_version: '1.0.2-preview.2' },
      { sendSubmit: true }
    );
    const client102 = createRexAgentStopClient('unix:///tmp/rex.sock', {
      capabilities: caps102,
      runCli: (args) => {
        calls.push(args);
        return { status: 0 };
      },
    });
    const res102 = client102.sendGracefulExit({
      blockId: 'block:1',
      expectedInstanceId: 'inst-1',
      sessionId: 'session:1',
    });
    expect(res102).toEqual({ method: 'send_submit', sent: true });
    expect(calls[0]).toContain('--submit');

    const calls101: (readonly string[])[] = [];
    const caps101 = parseRexCapabilities(
      'unix:///tmp/rex.sock',
      { methods: [{ name: 'target.resolve' }] },
      { instance_id: 'inst-1', rex_version: '1.0.1' }
    );
    const client101 = createRexAgentStopClient('unix:///tmp/rex.sock', {
      capabilities: caps101,
      runCli: (args) => {
        calls101.push(args);
        return { status: 0 };
      },
    });
    const res101 = client101.sendGracefulExit({
      blockId: 'block:1',
      expectedInstanceId: 'inst-1',
      sessionId: 'session:1',
    });
    expect(res101).toEqual({ method: 'send_and_enter', sent: true });
    expect(calls101).toHaveLength(2);
    expect(calls101[0]).toContain('send');
    expect(calls101[1]).toContain('send-key');
  });

  test.skipIf(!REX_AVAILABLE)(
    'end-to-end radio-test proof: cold-start -> prompt/ACK/reply -> attach/detach/transfer -> graceful stop -> reconciled closed state',
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-e2e-stop-'));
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
          '--restore=false',
          '--config',
          '/dev/null',
        ],
        { stderr: 'ignore', stdout: 'ignore' }
      );
      const identity = openIdentityStore(':memory:').unwrap();
      const inbox = new InboxStore(identity);
      const observations = new ObservationStore(identity);

      try {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (await Bun.file(socketPath).exists()) {
            break;
          }
          await setTimeout(25);
        }

        // 1. Ensure radio-test workspace + second review session for cross-session transfer.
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
        const reviewSession = invoke([
          'do',
          '-e',
          'return rex.call("session.create", { label = "radio-test-review" })',
          '--json',
        ]) as { session_id: string };

        // 2. Spawn a live disposable worker block that reacts cleanly to `/exit` on stdin.
        const workerWindow = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          local created, err = rex.call("session.new_window", {
            session_id = rex.args.sid,
            label = "radio-test-worker",
            layout = {
              block = {
                flavor = "com.superlogical.terminal.shell",
                label = "codex-worker",
                options = {
                  command = { "/bin/sh", "-c", rex.args.cmd },
                  login = false,
                  shell = "none",
                  exit = { on_completion = true },
                },
              },
            },
          })
          if err then error(tostring(err)) end
          return created
          `,
          '--args',
          JSON.stringify({
            cmd: 'while IFS= read -r line; do case "$line" in */exit*) exit 0 ;; esac; done',
            sid: workspace.sessionId,
          }),
          '--json',
        ]) as { block_ids: string[]; window_id: string };
        const [blockId] = workerWindow.block_ids;
        expect(blockId).toBeDefined();
        if (blockId === undefined) {
          return;
        }

        // Register & authorize the worker + coordinator.
        const worker = registerAgent(identity, {
          hostId: workspace.hostId,
          nativeSessionId: CODEX_UUID_1,
          profileKey: 'default',
          provider: 'codex',
        }).unwrap();
        const coordinator = registerAgent(identity, {
          hostId: workspace.hostId,
          nativeSessionId: CODEX_UUID_2,
          profileKey: 'default',
          provider: 'codex',
        }).unwrap();
        authorizeAgent(identity, {
          canonicalConversationId: worker.canonicalConversationId,
          confirm: true,
          expectedGeneration: 0,
          hostId: workspace.hostId,
          nativeSessionId: CODEX_UUID_1,
          operatorReference: 'e2e-proof',
          profileKey: 'default',
          provider: 'codex',
          rexBlockId: blockId,
          rexInstanceId: workspace.instanceId,
          rexServer: endpoint,
          rexSessionId: workspace.sessionId,
        }).unwrap();

        // 3. Prompt delivery -> recipient read/ACK/reply.
        const promptMsg = inbox
          .send({
            activation: 'request_delivery',
            body: 'Implement and verify the migration',
            hostId: workspace.hostId,
            idempotencyKey: 'e2e-prompt-1',
            recipientReference: worker.canonicalConversationId,
            senderActorId: coordinator.canonicalConversationId,
          })
          .unwrap();
        inbox
          .recordRead({
            messageId: promptMsg.id,
            provenance: { kind: 'native_tool', reference: 'e2e-read' },
            recipientActorId: worker.canonicalConversationId,
          })
          .unwrap();
        inbox
          .acknowledge({
            messageId: promptMsg.id,
            provenance: { kind: 'native_tool', reference: 'e2e-ack' },
            recipientActorId: worker.canonicalConversationId,
          })
          .unwrap();
        const replyMsg = inbox
          .reply({
            activation: 'inbox_only',
            body: 'Migration verified and green.',
            idempotencyKey: 'e2e-reply-1',
            messageId: promptMsg.id,
            provenance: { kind: 'native_tool', reference: 'e2e-reply' },
            recipientActorId: worker.canonicalConversationId,
          })
          .unwrap();
        expect(replyMsg.replyTo).toBe(promptMsg.id);

        // 4. Live float attach/minimize + cross-session transfer_window!
        const lifecycleClient = createRexBlockLifecycleClient(endpoint);
        const transferred = lifecycleClient
          .attach({
            authorizedBlockIds: new Set([blockId]),
            authorizedSessionId: workspace.sessionId,
            blockId,
            expectedInstanceId: workspace.instanceId,
            mode: 'transfer',
            toSessionId: reviewSession.session_id,
          })
          .unwrap();
        expect(transferred.action).toBe('transferred');
        expect(transferred.sessionId).toBe(reviewSession.session_id);

        // 5. Inspect live process after transfer -> block & process still alive in reviewSession!
        const stopClient = createRexAgentStopClient(endpoint);
        let liveSnap = stopClient.inspectTarget({
          blockId,
          expectedInstanceId: workspace.instanceId,
        });
        const snapDeadline = Date.now() + 3000;
        while (
          Date.now() < snapDeadline &&
          (liveSnap === null ||
            liveSnap.processPid === null ||
            liveSnap.processGeneration === null)
        ) {
          await setTimeout(50);
          liveSnap = stopClient.inspectTarget({
            blockId,
            expectedInstanceId: workspace.instanceId,
          });
        }
        expect(liveSnap?.found).toBe(true);
        expect(liveSnap?.sessionId).toBe(reviewSession.session_id);
        expect(liveSnap?.processPid).not.toBeNull();
        expect(liveSnap?.processGeneration).not.toBeNull();

        // 6. Graceful stop across the transferred session via real `rex send` + `send-key enter`!
        const stopped = await stopManagedAgent(
          identity,
          {
            confirm: true,
            conversationId: worker.canonicalConversationId,
            expectedBlockId: blockId,
            expectedInstanceId: workspace.instanceId,
            expectedProcessGeneration: liveSnap?.processGeneration ?? '',
            expectedProcessPid: liveSnap?.processPid ?? 0,
            expectedSessionId: workspace.sessionId,
            gracefulTimeoutMs: 5000,
            hostId: workspace.hostId,
            operatorReference: 'e2e-proof',
          },
          stopClient,
          observations
        );
        const receipt = stopped.unwrap();
        expect(receipt.action).toBe('graceful');
        expect(receipt.confirmedAbsent).toBe(true);
        expect(receipt.sessionId).toBe(reviewSession.session_id);
        expect(receipt.tombstoned).toBe(true);
        expect(receipt.historyPreserved).toBe(true);

        // 7. Reconciled closed state: binding ended, tombstone active, history preserved!
        expect(
          identity.currentBinding(worker.canonicalConversationId).unwrap()
            ?.endedAt
        ).not.toBeNull();
        expect(
          evaluateUserPromptTombstone(identity, {
            hookEventName: 'UserPromptSubmit',
            nativeSessionId: CODEX_UUID_1,
            provider: 'codex',
          }).allowed
        ).toBe(false);
        expect(inbox.getMessage(promptMsg.id).isOk()).toBe(true);
        expect(inbox.getMessage(replyMsg.id).isOk()).toBe(true);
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
    25_000
  );
});
