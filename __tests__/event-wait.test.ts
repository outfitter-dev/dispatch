import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { waitForAgentLifecycle } from '../src/runtime/event-wait.js';
import { recordWorkerOwnership } from '../src/runtime/worker-ownership.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const UUID_PARENT = '018f1f04-95d1-7b31-b90f-fdfb913ad941';
const UUID_CHILD_1 = '018f1f04-95d1-7b31-b90f-fdfb913ad942';
const UUID_CHILD_2 = '018f1f04-95d1-7b31-b90f-fdfb913ad943';

describe('Upgraded event.wait (DIS-147)', () => {
  test('never matches unknown unless explicitly requested, and returns bounded check-in handle on timeout', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity);
    try {
      const station = identity.ensureStation({ name: 'local' }).unwrap();
      const worker = registerAgent(identity, {
        nativeSessionId: UUID_PARENT,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      authorizeAgent(identity, {
        canonicalConversationId: worker.canonicalConversationId,
        confirm: true,
        expectedGeneration: 0,
        nativeSessionId: UUID_PARENT,
        operatorReference: 'op-1',
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'block:wait-1',
        rexInstanceId: 'inst-1',
        rexServer: 'unix:///tmp/rex.sock',
        rexSessionId: 'session:1',
        stationId: station.id,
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
      const station = identity.ensureStation({ name: 'local' }).unwrap();
      const parent = registerAgent(identity, {
        nativeSessionId: UUID_PARENT,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      const child1 = registerAgent(identity, {
        nativeSessionId: UUID_CHILD_1,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      const child2 = registerAgent(identity, {
        nativeSessionId: UUID_CHILD_2,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();

      recordWorkerOwnership(identity, {
        childConversationId: child1.canonicalConversationId,
        outliveParent: false,
        parentConversationId: parent.canonicalConversationId,
        stationId: station.id,
      }).unwrap();
      recordWorkerOwnership(identity, {
        childConversationId: child2.canonicalConversationId,
        outliveParent: false,
        parentConversationId: parent.canonicalConversationId,
        stationId: station.id,
      }).unwrap();

      // Parent completes turn 1 -> completionSeq = 1, state = 'done'.
      const parentKey = {
        nativeConversationId: UUID_PARENT,
        profileKey: 'default',
        provider: 'codex' as const,
        stationId: station.id,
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

      // Children: child1 done, child2 still working -> children: 'all' times out.
      for (const [uuid, stop] of [
        [UUID_CHILD_1, true],
        [UUID_CHILD_2, false],
      ] as const) {
        const key = {
          nativeConversationId: uuid,
          profileKey: 'default',
          provider: 'codex' as const,
          stationId: station.id,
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
            nativeConversationId: UUID_CHILD_2,
            profileKey: 'default',
            provider: 'codex',
            stationId: station.id,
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
});
