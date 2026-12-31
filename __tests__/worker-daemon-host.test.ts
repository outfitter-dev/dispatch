import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import type { DispatchLifecycleEvent } from '../src/daemon/worker-daemon.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { registerTestAgent } from './worker-daemon-fixture.js';

test.each(['regular', 'observe-only'])(
  '%s workers only report observations and replies from their own host',
  async (mode) => {
    const hookStateDir = mkdtempSync(join(tmpdir(), 'dispatch-host-events-'));
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity);
    const inbox = new InboxStore(identity);
    const listen = (hostId: string) => {
      const events: DispatchLifecycleEvent[] = [];
      const daemon = startWorkerDaemon({
        hookStateDir,
        hostId,
        identity,
        inbox,
        observations,
        observeOnly: mode === 'observe-only',
        onLifecycleEvent: (event) => {
          events.push(event);
        },
        pollIntervalMs: 0,
        startRexEventStream: false,
      });
      return { daemon, events };
    };
    const workers = ['first', 'second'].map((name) => {
      const { id: hostId } = identity.ensureHost({ name }).unwrap();
      const agent = registerTestAgent(identity, hostId);
      return { agent, hostId, ...listen(hostId) };
    });
    try {
      for (const { agent, hostId } of workers) {
        observations
          .recordNativeObservation({
            envelope: {
              captured_at: new Date().toISOString(),
              hook_event_name: 'SessionStart',
              schema_version: 1,
              session_id: agent.nativeSessionId,
              source: 'codex',
            },
            nativeKey: {
              hostId,
              nativeConversationId: agent.nativeSessionId,
              profileKey: 'default',
              provider: 'codex',
            },
          })
          .unwrap();
        const message = inbox
          .send({
            body: 'request',
            hostId,
            idempotencyKey: 'request',
            recipientReference: agent.id,
            senderActorId: registerTestAgent(identity, hostId).id,
          })
          .unwrap();
        inbox
          .reply({
            body: 'response',
            idempotencyKey: 'reply',
            messageId: message.id,
            provenance: { kind: 'operator', reference: 'fixture' },
            recipientActorId: agent.id,
          })
          .unwrap();
      }
      for (const { agent, daemon, events, hostId } of workers) {
        const summary = await daemon.runTick();
        expect(events).toMatchObject([
          { conversationId: agent.id, hostId, kind: 'session.started' },
          { conversationId: agent.id, hostId, kind: 'session.replied' },
        ]);
        expect(summary).toMatchObject({
          lifecycleEventsEmitted: 2,
          repliesObserved: 1,
        });
        await daemon.runTick();
        expect(events).toHaveLength(2);
        if (mode === 'regular') {
          await daemon.stop();
          const restarted = listen(hostId);
          try {
            await restarted.daemon.runTick();
            expect(restarted.events).toHaveLength(0);
          } finally {
            await restarted.daemon.stop();
          }
        }
      }
    } finally {
      for (const { daemon } of workers) {
        await daemon.stop();
      }
      identity.close();
      rmSync(hookStateDir, { force: true, recursive: true });
    }
  }
);
