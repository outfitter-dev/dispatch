import { Database } from 'bun:sqlite';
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

/**
 * One approved recipient whose pane cannot be read on the first tick, queued
 * ahead of more approved messages for another recipient than one tick sends.
 */
const setupUnreadablePane = (laterMessages: number) => {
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
  const coordinator = registerTestAgent(identity, host.id);
  const first = registerTestAgent(identity, host.id, {
    blockId: 'block:first',
    manage: true,
  });
  const later = registerTestAgent(identity, host.id, { manage: true });
  const send = (recipient: { id: string }, key: string): string =>
    inbox
      .send({
        activation: 'request_delivery',
        body: key,
        hostId: host.id,
        idempotencyKey: key,
        recipientReference: recipient.id,
        senderActorId: coordinator.id,
      })
      .unwrap().id;
  const firstIds = [send(first, 'first-1'), send(first, 'first-2')];
  for (let index = 0; index < laterMessages; index += 1) {
    send(later, `later-${index}`);
  }
  const submitted: string[] = [];
  let unreadableProbes = 1;
  const daemon = startWorkerDaemon({
    approvedSenderActorIds: new Set([coordinator.id]),
    codexPath: process.execPath,
    hookStateDir: hookDir,
    hostId: host.id,
    identity,
    inbox,
    observations: new ObservationStore(identity),
    pollIntervalMs: 0,
    screenProbe: () => {
      if (unreadableProbes > 0) {
        unreadableProbes -= 1;
        throw new Error('Rex command did not complete successfully');
      }
      return { attached: false, screenTail: null };
    },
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
    close: async (): Promise<void> => {
      await daemon.stop();
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    },
    daemon,
    /** How many of the first recipient's two messages have a delivery attempt, in order. */
    firstAttempts: (): number[] =>
      firstIds.map((id) => inbox.listAttempts(id).unwrap().length),
    submitted,
  };
};

type LockedStep = 'accept' | 'begin' | 'reserve';

/** Another connection holds the write lock during one inbox step. */
class LockedInbox extends InboxStore {
  lockedStep: LockedStep | null = null;
  other: Database | null = null;

  private during<TResult>(step: LockedStep, run: () => TResult): TResult {
    if (this.lockedStep !== step) {
      return run();
    }
    this.lockedStep = null;
    this.other?.run('BEGIN IMMEDIATE');
    try {
      return run();
    } finally {
      this.other?.run('ROLLBACK');
    }
  }

  override reserveAttempt(input: Parameters<InboxStore['reserveAttempt']>[0]) {
    return this.during('reserve', () => super.reserveAttempt(input));
  }

  override beginSubmission(attemptId: string) {
    return this.during('begin', () => super.beginSubmission(attemptId));
  }

  override recordAcceptedPending(
    input: Parameters<InboxStore['recordAcceptedPending']>[0]
  ) {
    return this.during('accept', () => super.recordAcceptedPending(input));
  }
}

/** Two approved messages for one recipient, and a second database connection. */
const setupTwoMessages = (firstBody = 'first') => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-delivery-'));
  const databasePath = join(stateDir, 'identity.db');
  const identity = openIdentityStore(databasePath).unwrap();
  let nowMs = Date.parse('2026-12-09T01:00:00.000Z');
  const inbox = new LockedInbox(identity, {
    attemptIdGenerator: randomUUID,
    clock: () => {
      nowMs += 1000;
      return new Date(nowMs).toISOString();
    },
    messageIdGenerator: randomUUID,
  });
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const coordinator = registerTestAgent(identity, host.id);
  const worker = registerTestAgent(identity, host.id, { manage: true });
  const names = new Map<string, string>();
  for (const [name, body] of [
    ['first', firstBody],
    ['second', 'second'],
  ] as const) {
    const sent = inbox
      .send({
        activation: 'request_delivery',
        body,
        hostId: host.id,
        idempotencyKey: name,
        recipientReference: worker.id,
        senderActorId: coordinator.id,
      })
      .unwrap();
    names.set(sent.id, name);
  }
  const other = new Database(databasePath);
  inbox.other = other;
  const submitted: string[] = [];
  const daemon = startWorkerDaemon({
    approvedSenderActorIds: new Set([coordinator.id]),
    codexPath: process.execPath,
    hookStateDir: join(stateDir, 'hooks'),
    hostId: host.id,
    identity,
    inbox,
    observations: new ObservationStore(identity),
    pollIntervalMs: 0,
    startRexEventStream: false,
    submitCodexQueue: (input) => {
      for (const [id, name] of names) {
        if (input.message.includes(id)) {
          submitted.push(name);
        }
      }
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
    close: async (): Promise<void> => {
      await daemon.stop();
      other.close();
      identity.close();
      rmSync(stateDir, { force: true, recursive: true });
    },
    daemon,
    lockDuring: (step: LockedStep): void => {
      inbox.lockedStep = step;
    },
    submitted,
  };
};

describe('Worker daemon automatic delivery while the database is locked', () => {
  test.each(['reserve', 'begin'] as const)(
    'keeps the order when the %s step cannot be recorded',
    async (step) => {
      const fixture = setupTwoMessages();
      try {
        fixture.lockDuring(step);
        await fixture.daemon.runTick();
        expect(fixture.submitted).toEqual([]);

        for (let tick = 0; tick < 4; tick += 1) {
          await fixture.daemon.runTick();
        }
        expect(fixture.submitted).toEqual(['first', 'second']);
      } finally {
        await fixture.close();
      }
    }
  );

  test('never repeats a message whose acceptance could not be recorded', async () => {
    const fixture = setupTwoMessages();
    try {
      fixture.lockDuring('accept');
      await fixture.daemon.runTick();
      expect(fixture.submitted[0]).toBe('first');

      for (let tick = 0; tick < 4; tick += 1) {
        await fixture.daemon.runTick();
      }
      expect(fixture.submitted).toEqual(['first', 'second']);
    } finally {
      await fixture.close();
    }
  });

  test('a message that is refused for good does not hold the next one', async () => {
    const fixture = setupTwoMessages('first\0');
    try {
      await fixture.daemon.runTick();
      expect(fixture.submitted).toEqual(['second']);
    } finally {
      await fixture.close();
    }
  });
});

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

  test('a message held back on one tick is tried again on the next, ahead of the rest of the queue', async () => {
    const fixture = setupUnreadablePane(200);
    try {
      const first = await fixture.daemon.runTick();
      expect(first.probeFailures).toBe(1);
      // The later message for the same recipient waits behind the first.
      expect(fixture.firstAttempts()).toEqual([0, 0]);
      expect(first.autoDelivered).toBeGreaterThan(0);

      // The scan is far from wrapping, and the held-back message goes out now.
      await fixture.daemon.runTick();
      expect(fixture.firstAttempts()).toEqual([1, 0]);

      await fixture.daemon.runTick();
      expect(fixture.firstAttempts()).toEqual([1, 1]);
      expect(fixture.submitted.length).toBeLessThan(202);

      for (let tick = 0; tick < 4; tick += 1) {
        await fixture.daemon.runTick();
      }
      expect(fixture.submitted).toHaveLength(202);
      expect(new Set(fixture.submitted).size).toBe(2);
      expect(fixture.firstAttempts()).toEqual([1, 1]);
    } finally {
      await fixture.close();
    }
  });
});
