import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Trails from '@ontrails/core';

import { pendingDeliveryPageSql } from '../src/daemon/pending-delivery.js';
import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { registerTestAgent } from './worker-daemon-fixture.js';

const setup = (heldBacklog: number, recipient: 'other' | 'same') => {
  const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-delivery-'));
  const identity = openIdentityStore(':memory:').unwrap();
  let nowMs = Date.parse('2026-12-09T01:00:00.000Z');
  const inbox = new InboxStore(identity, {
    attemptIdGenerator: randomUUID,
    clock: () => {
      nowMs += 1000;
      return new Date(nowMs).toISOString();
    },
    messageIdGenerator: randomUUID,
  });
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const worker = registerTestAgent(identity, host.id, { manage: true });
  const coordinator = registerTestAgent(identity, host.id);
  const peer = registerTestAgent(identity, host.id);
  for (let index = 0; index < heldBacklog; index += 1) {
    inbox
      .send({
        activation: 'request_delivery',
        body: `peer request ${index}`,
        hostId: host.id,
        idempotencyKey: `peer-${index}`,
        recipientReference: worker.id,
        senderActorId: peer.id,
      })
      .unwrap();
  }
  const target =
    recipient === 'same'
      ? worker
      : registerTestAgent(identity, host.id, { manage: true });
  const approved = inbox
    .send({
      activation: 'request_delivery',
      body: 'approved request',
      hostId: host.id,
      idempotencyKey: 'approved-1',
      recipientReference: target.id,
      senderActorId: coordinator.id,
    })
    .unwrap();
  const submitted: string[] = [];
  const daemon = startWorkerDaemon({
    approvedSenderActorIds: new Set([coordinator.id]),
    codexPath: process.execPath,
    hookStateDir: hookDir,
    hostId: host.id,
    identity,
    inbox,
    observations: new ObservationStore(identity),
    pollIntervalMs: 0,
    startRexEventStream: false,
    submitCodexQueue: (input) => {
      submitted.push(input.threadId);
      return Promise.resolve(
        Trails.Result.ok({
          queueId: 'codex-queue-1',
          status: 'accepted_pending' as const,
          threadId: input.threadId,
        })
      );
    },
  });
  return {
    approved,
    close: async (): Promise<void> => {
      await daemon.stop();
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    },
    daemon,
    inbox,
    submitted,
    target,
  };
};

describe('Worker daemon automatic delivery with held messages', () => {
  test('delivers an approved message queued behind a page of held messages in one tick', async () => {
    const fixture = setup(200, 'same');
    try {
      const tick = await fixture.daemon.runTick();
      expect(tick.autoDelivered).toBe(1);
      expect(fixture.submitted).toEqual([fixture.target.nativeSessionId]);
      expect(
        fixture.inbox.listAttempts(fixture.approved.id).unwrap()
      ).toHaveLength(1);

      const next = await fixture.daemon.runTick();
      expect(next.autoDelivered).toBe(0);
      expect(fixture.submitted).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test('held messages for one recipient do not delay another recipient', async () => {
    const fixture = setup(450, 'other');
    try {
      const tick = await fixture.daemon.runTick();
      expect(tick.autoDelivered).toBe(1);
      expect(fixture.submitted).toEqual([fixture.target.nativeSessionId]);
    } finally {
      await fixture.close();
    }
  });

  test('keeps scanning on later ticks when held messages exceed one tick of scanning', async () => {
    const fixture = setup(4100, 'same');
    try {
      const first = await fixture.daemon.runTick();
      expect(first.autoDelivered).toBe(0);
      const second = await fixture.daemon.runTick();
      expect(second.autoDelivered).toBe(1);
      expect(fixture.submitted).toHaveLength(1);
      const third = await fixture.daemon.runTick();
      expect(third.autoDelivered).toBe(0);
      expect(fixture.submitted).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test('each page of the scan seeks past the cursor instead of rereading the queue', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      // Opening the inbox creates its tables.
      const inbox = new InboxStore(identity);
      expect(inbox).toBeDefined();
      const plan = identity
        .databaseConnection()
        .query<{ detail: string }, []>(
          `EXPLAIN QUERY PLAN ${pendingDeliveryPageSql({ excludeHostedOwned: false, pageSize: 200 })}`
        )
        .all()
        .map((step) => step.detail);
      // Live bindings drive the scan; each one seeks its recipient's messages
      // from the cursor through the (recipient, created_at, id) index.
      expect(plan[0]).toBe('SCAN rb');
      expect(plan[1]).toContain(
        'SEARCH m USING INDEX inbox_messages_recipient (recipient_actor_id=? AND (created_at,id)>(?,?))'
      );
    } finally {
      identity.close();
    }
  });
});
