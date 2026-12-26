import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCliHarness } from '@ontrails/testing/cli';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { app } from '../src/app.js';
import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import { waitForAgentLifecycle } from '../src/runtime/event-wait.js';
import { recordWorkerOwnership } from '../src/runtime/worker-ownership.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

import { operatorPermit } from './operator-permit-fixture.js';

const UUID_PARENT = '018f1f04-95d1-7b31-b90f-fdfb913ad941';
const UUID_CHILD_1 = '018f1f04-95d1-7b31-b90f-fdfb913ad942';
const UUID_CHILD_2 = '018f1f04-95d1-7b31-b90f-fdfb913ad943';

describe('Upgraded event.wait (DIS-147)', () => {
  test('never matches unknown unless explicitly requested, and returns bounded check-in handle on timeout', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity);
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const worker = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: UUID_PARENT,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      authorizeAgent(identity, {
        canonicalConversationId: worker.canonicalConversationId,
        confirm: true,
        expectedGeneration: 0,
        hostId: host.id,
        nativeSessionId: UUID_PARENT,
        operatorReference: 'op-1',
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'block:wait-1',
        rexInstanceId: 'inst-1',
        rexServer: 'unix:///tmp/rex.sock',
        rexSessionId: 'session:1',
      }).unwrap();

      // State is 'unknown': waiting for ['idle', 'done', 'blocked', 'exited'] must time out cleanly.
      const timedOut = await waitForAgentLifecycle(
        identity,
        {
          agentId: worker.canonicalConversationId,
          pollIntervalMs: 15,
          timeoutMs: 45,
          until: ['idle', 'done', 'blocked', 'exited'],
        },
        observations
      );
      const res = timedOut.unwrap();
      expect(res.matched).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.target).toMatchObject({
        blockId: 'block:wait-1',
        conversationId: worker.canonicalConversationId,
        matched: false,
        sessionId: 'session:1',
        state: 'unknown',
      });

      // Explicitly requesting 'unknown' matches immediately.
      const explicitUnknown = await waitForAgentLifecycle(
        identity,
        {
          agentId: worker.canonicalConversationId,
          pollIntervalMs: 15,
          timeoutMs: 100,
          until: ['unknown'],
        },
        observations
      );
      expect(explicitUnknown.unwrap().matched).toBe(true);
    } finally {
      identity.close();
    }
  });

  test('supports completion_seq-aware done waits, opt-in bounded transcript reads, and --children all', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-wait-transcript-'));
    const transcriptPath = join(tempDir, 'rollout.jsonl');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        payload: {
          content: [
            { text: 'All checks passed cleanly.', type: 'output_text' },
          ],
          role: 'assistant',
        },
        turn_id: 'turn-final',
        type: 'response_item',
      })}\n`
    );

    const nowIso = new Date().toISOString();
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity, {
      clock: () => nowIso,
    });
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const parent = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: UUID_PARENT,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      const child1 = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: UUID_CHILD_1,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      const child2 = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: UUID_CHILD_2,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();

      recordWorkerOwnership(identity, {
        childConversationId: child1.canonicalConversationId,
        hostId: host.id,
        outliveParent: false,
        parentConversationId: parent.canonicalConversationId,
      }).unwrap();
      recordWorkerOwnership(identity, {
        childConversationId: child2.canonicalConversationId,
        hostId: host.id,
        outliveParent: false,
        parentConversationId: parent.canonicalConversationId,
      }).unwrap();

      // Parent completes turn 1 -> completionSeq = 1, state = 'done'.
      const parentKey = {
        hostId: host.id,
        nativeConversationId: UUID_PARENT,
        profileKey: 'default',
        provider: 'codex' as const,
      };
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'UserPromptSubmit',
            schema_version: 1,
            session_id: UUID_PARENT,
            source: 'codex',
            transcript_path: transcriptPath,
          },
          nativeKey: parentKey,
        })
        .unwrap();
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'Stop',
            schema_version: 1,
            session_id: UUID_PARENT,
            source: 'codex',
            transcript_path: transcriptPath,
          },
          nativeKey: parentKey,
        })
        .unwrap();

      // Waiting with afterCompletionSeq: 1 does NOT match completionSeq 1.
      const staleDone = await waitForAgentLifecycle(
        identity,
        {
          afterCompletionSeq: 1,
          agentId: parent.canonicalConversationId,
          pollIntervalMs: 10,
          timeoutMs: 35,
          until: ['done'],
        },
        observations
      );
      expect(staleDone.unwrap().timedOut).toBe(true);

      // Waiting with afterCompletionSeq: 0 matches immediately and includes bounded transcript!
      const freshDone = await waitForAgentLifecycle(
        identity,
        {
          afterCompletionSeq: 0,
          agentId: parent.canonicalConversationId,
          includeTranscript: true,
          pollIntervalMs: 10,
          timeoutMs: 100,
          until: ['done'],
        },
        observations
      );
      const doneVal = freshDone.unwrap();
      expect(doneVal.matched).toBe(true);
      expect(doneVal.target.completionSeq).toBe(1);
      expect(doneVal.target.transcriptText).toBe('All checks passed cleanly.');

      // On the command line --until takes the place of the default states.
      const cli = createCliHarness({
        ctx: { permit: operatorPermit },
        graph: app,
        resources: { 'store.identity': identity },
      });
      const command = `event wait --agent-id ${parent.canonicalConversationId} --timeout-ms 30 --poll-interval-ms 10`;
      const byDefault = await cli.run(command);
      expect(byDefault.json).toMatchObject({
        matched: true,
        until: ['done', 'blocked', 'exited'],
      });
      const otherState = await cli.run(`${command} --until idle`);
      expect(otherState.json).toMatchObject({
        matched: false,
        until: ['idle'],
      });

      // Children: child1 done, child2 still working -> children: 'all' times out.
      for (const [uuid, stop] of [
        [UUID_CHILD_1, true],
        [UUID_CHILD_2, false],
      ] as const) {
        const key = {
          hostId: host.id,
          nativeConversationId: uuid,
          profileKey: 'default',
          provider: 'codex' as const,
        };
        observations
          .recordNativeObservation({
            envelope: {
              captured_at: nowIso,
              hook_event_name: 'UserPromptSubmit',
              schema_version: 1,
              session_id: uuid,
              source: 'codex',
            },
            nativeKey: key,
          })
          .unwrap();
        if (stop) {
          observations
            .recordNativeObservation({
              envelope: {
                captured_at: nowIso,
                hook_event_name: 'Stop',
                schema_version: 1,
                session_id: uuid,
                source: 'codex',
              },
              nativeKey: key,
            })
            .unwrap();
        }
      }

      const partialChildren = await waitForAgentLifecycle(
        identity,
        {
          agentId: parent.canonicalConversationId,
          children: 'all',
          pollIntervalMs: 10,
          timeoutMs: 35,
          until: ['done', 'exited'],
        },
        observations
      );
      expect(partialChildren.unwrap().matched).toBe(false);
      expect(partialChildren.unwrap().children).toHaveLength(2);

      // Now child2 stops -> children: 'all' matches!
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'Stop',
            schema_version: 1,
            session_id: UUID_CHILD_2,
            source: 'codex',
          },
          nativeKey: {
            hostId: host.id,
            nativeConversationId: UUID_CHILD_2,
            profileKey: 'default',
            provider: 'codex',
          },
        })
        .unwrap();

      const allChildren = await waitForAgentLifecycle(
        identity,
        {
          agentId: parent.canonicalConversationId,
          children: 'all',
          pollIntervalMs: 10,
          timeoutMs: 100,
          until: ['done', 'exited'],
        },
        observations
      );
      expect(allChildren.unwrap().matched).toBe(true);
      expect(allChildren.unwrap().mode).toBe('children_all');
    } finally {
      identity.close();
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  test('shares canonical hook source with worker daemon (no duplicate events or parent notices) and skips screen inspection for ended bindings', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-wait-reg-'));
    const hooksDir = join(tempDir, 'hooks');
    const identity = openIdentityStore(join(tempDir, 'dispatch.db')).unwrap();
    try {
      const host = identity.ensureHost({ name: 'wait-reg-st' }).unwrap();
      const parent = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: UUID_PARENT,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      const child = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: UUID_CHILD_1,
        profileKey: 'default',
        provider: 'claude',
      }).unwrap();
      recordWorkerOwnership(identity, {
        childConversationId: child.canonicalConversationId,
        hostId: host.id,
        outliveParent: false,
        parentConversationId: parent.canonicalConversationId,
      }).unwrap();

      const bound = identity
        .bindRuntime({
          authority: 'manage',
          conversationId: child.canonicalConversationId,
          expectedGeneration: 0,
          hostId: host.id,
          nativeConversationId: UUID_CHILD_1,
          profileKey: 'default',
          provider: 'claude',
          rexBlockId: 'block:ended-1',
          rexInstanceId: 'inst:1',
          rexServer: 'unix:///nonexistent/rex.sock',
          rexSessionId: 'session:1',
        })
        .unwrap();
      identity
        .databaseConnection()
        .query(
          'UPDATE runtime_bindings SET ended_at = ? WHERE conversation_id = ? AND generation = ?'
        )
        .run(
          new Date().toISOString(),
          child.canonicalConversationId,
          bound.generation
        );

      const observations = new ObservationStore(identity);
      const inbox = createInboxStore(identity).unwrap();

      const day = new Date().toISOString().slice(0, 10);
      const hookPath = join(hooksDir, `${day}.jsonl`);
      Bun.spawnSync(['mkdir', '-p', hooksDir]);
      chmodSync(hooksDir, 0o700);
      writeFileSync(
        hookPath,
        `${JSON.stringify({
          captured_at: new Date().toISOString(),
          hook_event_name: 'Notification',
          notification_type: 'permission_prompt',
          schema_version: 1,
          session_id: UUID_CHILD_1,
          source: 'claude',
        })}\n`,
        { mode: 0o600 }
      );

      const daemon = startWorkerDaemon({
        hookStateDir: hooksDir,
        hostId: host.id,
        identity,
        pollIntervalMs: 60_000,
      });
      try {
        await daemon.runTick();
        const eventCountAfterDaemon = identity
          .databaseConnection()
          .query<{ count: number }, [string]>(
            'SELECT count(*) AS count FROM observation_events WHERE conversation_id = ?'
          )
          .get(child.canonicalConversationId)?.count;
        const parentInboxAfterDaemon = inbox
          .listInbox(parent.canonicalConversationId)
          .unwrap();
        expect(eventCountAfterDaemon).toBe(1);
        expect(parentInboxAfterDaemon).toHaveLength(1);

        const waited = await waitForAgentLifecycle(
          identity,
          {
            agentId: child.canonicalConversationId,
            hookStateDir: hooksDir,
            includeScreen: true,
            pollIntervalMs: 10,
            timeoutMs: 50,
            until: ['exited', 'blocked'],
          },
          observations
        );
        expect(waited.isOk()).toBe(true);
        expect(waited.unwrap().target.screenText).toBeNull();

        await daemon.runTick();
        const eventCountAfterWait = identity
          .databaseConnection()
          .query<{ count: number }, [string]>(
            'SELECT count(*) AS count FROM observation_events WHERE conversation_id = ?'
          )
          .get(child.canonicalConversationId)?.count;
        const parentInboxAfterWait = inbox
          .listInbox(parent.canonicalConversationId)
          .unwrap();
        expect(eventCountAfterWait).toBe(1);
        expect(parentInboxAfterWait).toHaveLength(1);
      } finally {
        await daemon.stop();
      }
    } finally {
      identity.close();
      rmSync(tempDir, { force: true, recursive: true });
    }
  });
});
