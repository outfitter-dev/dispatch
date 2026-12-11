import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import { openHostQueue } from '../src/hosted/host-queue.js';

const host = { hostId: 'studio', incarnation: 'first', tenantId: 'tenant' };
const envelope = (id: string, body = id) => ({
  actorId: 'actor',
  grantId: 'grant',
  receipt: {
    body,
    createdAt: '2026-12-10T00:00:00Z',
    expiresAt: '2026-12-11T00:00:00Z',
    id,
    originConversationId: 'source',
    providerReceipt: null,
    rejection: null,
    reply: null,
    reservedAt: null,
    target: { id: 'target' },
  },
  tenantId: 'tenant',
});
const outcome = {
  localMessageId: 'local',
  reference: 'local-reservation',
  state: 'admitted' as const,
};

test('host queue orders committed work, fences generations and deduplicates ACKs', () => {
  const db = new Database(':memory:');
  try {
    const queue = openHostQueue(db, host);
    queue.enqueue([envelope('one'), envelope('two')]);
    const first = queue.claim();
    expect(queue.next()?.sequence).toBe(1);
    expect(() => queue.enqueue([envelope('one', 'changed')])).toThrow(
      'operation_conflict'
    );
    expect(() => queue.ack(first, 2, 'two', outcome)).toThrow('sequence_gap');
    const second = queue.claim();
    expect(() => queue.ack(first, 1, 'one', outcome)).toThrow(
      'connection_superseded'
    );
    queue.ack(second, 1, 'one', outcome);
    queue.ack(second, 1, 'one', outcome);
    expect(queue.next()?.sequence).toBe(2);
    expect(() =>
      queue.ack(second, 1, 'one', { ...outcome, localMessageId: 'other' })
    ).toThrow('admission_conflict');
    const reopened = openHostQueue(db, host);
    expect(reopened.next()?.operationId).toBe('two');
    const other = openHostQueue(db, { ...host, tenantId: 'other' });
    expect(other.next()).toBeNull();
  } finally {
    db.close();
  }
});
