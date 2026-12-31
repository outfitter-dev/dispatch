import { expect, test } from 'bun:test';

import {
  createExitReports,
  ensureCursorTable,
} from '../src/daemon/exit-reports.js';
import { stopManagedAgent } from '../src/runtime/agent-stop.js';
import type { AgentStopClient } from '../src/runtime/agent-stop.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { launchOwnedChild } from './worker-daemon-fixture.js';

for (const confirmed of [true, false]) {
  test(`a requested Codex stop reports an exit only with confirmed absence (${confirmed})`, async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const world = launchOwnedChild(identity);
      const database = identity.databaseConnection();
      ensureCursorTable(database);
      const reports = createExitReports({
        clock: () => new Date(),
        database,
        hostId: world.hostId,
      });
      let requested = false;
      const client: AgentStopClient = {
        forceCloseBlock: () => {
          requested = true;
          return true;
        },
        inspectTarget: () => ({
          blockId: 'block:child',
          found: !(requested && confirmed),
          instanceId: 'instance-one',
          processExited: requested && confirmed,
          processGeneration: 'generation-1',
          processPid: 123,
          sessionId: 'session:owned',
          status: requested ? 'absent' : 'present',
          ...(requested && !confirmed ? { status: 'inconclusive' } : {}),
        }),
        sendGracefulExit: () => ({ method: 'send_and_enter', sent: true }),
      };
      const result = await stopManagedAgent(
        identity,
        {
          confirm: true,
          conversationId: world.child.canonicalConversationId,
          expectedBlockId: 'block:child',
          expectedInstanceId: 'instance-one',
          expectedProcessGeneration: 'generation-1',
          expectedProcessPid: 123,
          expectedSessionId: 'session:owned',
          force: true,
          gracefulTimeoutMs: 100,
          hostId: world.hostId,
          operatorReference: 'test/confirmed-stop',
        },
        client
      );
      expect(result.isOk()).toBe(confirmed);
      const pending = reports.pending();
      if (!confirmed) {
        expect(pending).toEqual([]);
        expect(world.launchState()).toBe('ready');
        return;
      }
      expect(world.launchState()).toBe('closed');
      expect(pending).toEqual([
        {
          blockId: 'block:child',
          conversationId: world.child.canonicalConversationId,
          exitCode: null,
          exitVerified: false,
          generation: 1,
          idempotencyKey: 'launch-child',
          lifecycleClosed: true,
          state: 'missing',
        },
      ]);
      // A resumed generation can replace its tombstone before the daemon runs.
      // The old launch's durable closure still needs exactly one report.
      database.run(
        'UPDATE managed_session_tombstones SET binding_generation=binding_generation+1, block_id=? WHERE conversation_id=?',
        ['block:replacement', world.child.canonicalConversationId]
      );
      const reopened = createExitReports({
        clock: () => new Date(),
        database,
        hostId: world.hostId,
      });
      expect(reopened.pending()).toEqual(pending);
      const [exit] = pending;
      if (exit === undefined) {
        throw new Error('Expected a confirmed stop report');
      }
      expect(reopened.claim(exit)).toBe(true);
      expect(reports.claim(exit)).toBe(false);
      expect(reports.pending()).toEqual([]);
    } finally {
      identity.close();
    }
  });
}
