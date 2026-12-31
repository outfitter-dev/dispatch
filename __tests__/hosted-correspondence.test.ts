import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';

const principal = {
  actorId: 'actor-a',
  grantId: 'grant-a',
  sessionMarker: 'marker-a',
  tenantId: 'tenant-a',
};
const sender = {
  bindingGeneration: 1,
  conversationId: 'origin-a',
  routeFingerprint: 'origin',
};
const host = {
  hostId: 'studio',
  incarnation: 'incarnation-a',
  tenantId: 'tenant-a',
};
const target = {
  bindingGeneration: 1,
  contractHash: 'contract-v1',
  hostId: 'studio',
  hostIncarnation: 'incarnation-a',
  id: 'target-a',
  routeFingerprint: 'a'.repeat(64),
};
const request = {
  body: 'synthetic work',
  expiresAt: '2026-12-11T00:00:00.000Z',
  operationKey: 'work-a',
  targetId: 'target-a',
};
const setup = (database = new Database(':memory:')) => {
  let active = true;
  let clock = Date.parse('2026-12-10T23:00:00.000Z');
  let currentTarget = target;
  const service = createHostedCorrespondence({
    database,
    now: () => clock,
    resolveSender: (caller: typeof principal, capability: string) =>
      active &&
      caller.grantId === principal.grantId &&
      capability === 'secret-a'
        ? sender
        : null,
    resolveTarget: () => currentTarget,
  });
  return {
    advance: (value: number) => {
      clock += value;
    },
    changeTarget: () => {
      currentTarget = { ...target, bindingGeneration: 2 };
    },
    database,
    revoke: () => {
      active = false;
    },
    service,
  };
};

test('admission survives restart, retries preserve identity, and sibling direct IDs stay private', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-correspondence-'));
  const path = join(directory, 'test.sqlite');
  try {
    let fixture = setup(new Database(path));
    const admitted = fixture.service.admit(principal, 'secret-a', request);
    expect(fixture.service.admit(principal, 'secret-a', request)).toEqual(
      admitted
    );
    expect(() =>
      fixture.service.admit(principal, 'secret-a', {
        ...request,
        body: 'changed',
      })
    ).toThrow('operation_conflict');
    fixture.database.close();
    fixture = setup(new Database(path));
    expect(fixture.service.inspect(principal, 'secret-a', admitted.id)).toEqual(
      admitted
    );
    expect(() =>
      fixture.service.inspect(
        { ...principal, actorId: 'actor-b' },
        'secret-a',
        admitted.id
      )
    ).toThrow('operation_unavailable');
    fixture.revoke();
    expect(() =>
      fixture.service.inspect(principal, 'secret-a', admitted.id)
    ).toThrow('sender_unavailable');
    fixture.database.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('host receipt freezes local lineage and derives the original return mailbox', () => {
  const { service, database } = setup();
  try {
    const admitted = service.admit(principal, 'secret-a', request);
    expect(() =>
      service.reserve({ ...host, incarnation: 'old' }, admitted.id, target)
    ).toThrow('operation_unavailable');
    expect(() =>
      service.reserve(host, admitted.id, {
        ...target,
        routeFingerprint: 'b'.repeat(64),
      })
    ).toThrow('target_changed');
    service.reserve(host, admitted.id, target);
    const receipt = {
      localMessageId: 'local-a',
      receiptReference: 'native-accepted-a',
      state: 'accepted' as const,
    };
    service.recordReceipt(host, admitted.id, receipt);
    service.recordReceipt(host, admitted.id, receipt);
    expect(() =>
      service.recordReceipt(host, admitted.id, {
        ...receipt,
        localMessageId: 'other',
      })
    ).toThrow('receipt_conflict');
    expect(() =>
      service.recordReply(host, admitted.id, {
        body: 'reply',
        localReplyId: 'reply-a',
        replyToLocalMessageId: 'wrong',
      })
    ).toThrow('reply_lineage_mismatch');
    const reply = {
      body: 'reply',
      localReplyId: 'reply-a',
      replyToLocalMessageId: 'local-a',
    };
    service.recordReply(host, admitted.id, reply);
    service.recordReply(host, admitted.id, reply);
    expect(service.inspect(principal, 'secret-a', admitted.id)).toMatchObject({
      originConversationId: 'origin-a',
      providerReceipt: receipt,
      reply,
    });
    expect(() =>
      service.recordReply(host, admitted.id, { ...reply, body: 'changed' })
    ).toThrow('reply_conflict');
  } finally {
    database.close();
  }
});

test('unknown submission stays held and a changed target cannot reserve a frozen operation', () => {
  const { service, database, changeTarget } = setup();
  try {
    const admitted = service.admit(principal, 'secret-a', request);
    changeTarget();
    expect(() =>
      service.reserve(host, admitted.id, { ...target, bindingGeneration: 2 })
    ).toThrow('target_changed');
    service.reserve(host, admitted.id, target);
    service.recordReceipt(host, admitted.id, {
      localMessageId: 'local-a',
      receiptReference: 'connection-lost',
      state: 'unknown',
    });
    expect(
      service.reserve(host, admitted.id, target).providerReceipt?.state
    ).toBe('unknown');
    expect(() =>
      service.recordReceipt(host, admitted.id, {
        localMessageId: 'local-a',
        receiptReference: 'resubmitted',
        state: 'accepted',
      })
    ).toThrow('receipt_conflict');
  } finally {
    database.close();
  }
});

test('one process is granted the submission of a reserved operation, also after a restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-correspondence-'));
  const path = join(directory, 'test.sqlite');
  try {
    let { database, service } = setup(new Database(path));
    const { id } = service.admit(principal, 'secret-a', request);
    expect(() => service.claimSubmission(host, id, 'process-a')).toThrow(
      'operation_unreserved'
    );
    service.reserve(host, id, target);
    expect(() =>
      service.claimSubmission(
        { ...host, incarnation: 'incarnation-b' },
        id,
        'process-a'
      )
    ).toThrow('operation_unavailable');
    // A probe leaves the claim for the process that takes it.
    expect(service.claimSubmission(host, id, 'process-b', true).claimed).toBe(
      true
    );
    expect(service.claimSubmission(host, id, 'process-a')).toEqual({
      claimed: true,
      providerReceipt: null,
    });
    database.close();
    ({ database, service } = setup(new Database(path)));
    expect(service.claimSubmission(host, id, 'process-b')).toEqual({
      claimed: false,
      providerReceipt: null,
    });
    // The first process may repeat a claim whose answer it lost.
    expect(service.claimSubmission(host, id, 'process-a').claimed).toBe(true);
    const providerReceipt = {
      localMessageId: 'local-a',
      receiptReference: 'native-a',
      state: 'accepted',
    } as const;
    service.recordReceipt(host, id, providerReceipt);
    expect(service.claimSubmission(host, id, 'process-a')).toEqual({
      claimed: false,
      providerReceipt,
    });
    database.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('bounded wait sees a fast committed reply and times out with the same durable receipt', async () => {
  const { service, database } = setup();
  try {
    const admitted = service.admit(principal, 'secret-a', request);
    const wait = service.wait(principal, 'secret-a', admitted.id, 1000);
    service.reserve(host, admitted.id, target);
    service.recordReceipt(host, admitted.id, {
      localMessageId: 'local-a',
      receiptReference: 'accepted',
      state: 'accepted',
    });
    service.recordReply(host, admitted.id, {
      body: 'reply',
      localReplyId: 'reply-a',
      replyToLocalMessageId: 'local-a',
    });
    expect(await wait).toMatchObject({
      receipt: { id: admitted.id, reply: { body: 'reply' } },
      timedOut: false,
    });
    const second = service.admit(principal, 'secret-a', {
      ...request,
      operationKey: 'work-b',
    });
    expect(await service.wait(principal, 'secret-a', second.id, 0)).toEqual({
      receipt: second,
      timedOut: true,
    });
  } finally {
    database.close();
  }
});

test('host catch-up is bounded and scopes cursors and local receipt IDs', () => {
  const { service, database } = setup();
  try {
    const a = service.admit(principal, 'secret-a', request);
    const b = service.admit(principal, 'secret-a', {
      ...request,
      operationKey: 'work-b',
    });
    expect(service.pending(host, 1).map((entry) => entry.receipt.id)).toEqual([
      a.id,
    ]);
    expect(
      service.pending(host, 1, a.id).map((entry) => entry.receipt.id)
    ).toEqual([b.id]);
    expect(service.pending({ ...host, tenantId: 'other' }, 10)).toEqual([]);
    expect(() =>
      service.pending({ ...host, hostId: 'other' }, 10, a.id)
    ).toThrow('operation_unavailable');
    service.reserve(host, a.id, target);
    service.reserve(host, b.id, target);
    const receipt = {
      localMessageId: 'local-a',
      receiptReference: 'accepted',
      state: 'accepted' as const,
    };
    service.recordReceipt(host, a.id, receipt);
    expect(() => service.recordReceipt(host, b.id, receipt)).toThrow(
      'receipt_conflict'
    );
    expect(service.pending(host, 10).map((entry) => entry.receipt.id)).toEqual([
      b.id,
    ]);
  } finally {
    database.close();
  }
});

test('every wait poll rechecks sender authority and rejects a revoked grant', async () => {
  const fixture = setup();
  try {
    const admitted = fixture.service.admit(principal, 'secret-a', request);
    const waiting = fixture.service.wait(
      principal,
      'secret-a',
      admitted.id,
      1000
    );
    fixture.revoke();
    await expect(waiting).rejects.toThrow('sender_unavailable');
  } finally {
    fixture.database.close();
  }
});

test('one durable local reply cannot be attached to two operations', () => {
  const { service, database } = setup();
  try {
    const a = service.admit(principal, 'secret-a', request);
    const b = service.admit(principal, 'secret-a', {
      ...request,
      operationKey: 'work-b',
    });
    for (const operation of [a, b]) {
      service.reserve(host, operation.id, target);
      service.recordReceipt(host, operation.id, {
        localMessageId: operation.id,
        receiptReference: 'accepted',
        state: 'accepted',
      });
    }
    service.recordReply(host, a.id, {
      body: 'a',
      localReplyId: 'one-reply',
      replyToLocalMessageId: a.id,
    });
    expect(() =>
      service.recordReply(host, b.id, {
        body: 'b',
        localReplyId: 'one-reply',
        replyToLocalMessageId: b.id,
      })
    ).toThrow('reply_conflict');
    expect(service.inspect(principal, 'secret-a', b.id).reply).toBeNull();
  } finally {
    database.close();
  }
});

test('normalizes supported expiry timestamps before queue filtering and idempotency', () => {
  const { service, database, advance } = setup();
  try {
    const input = { ...request, expiresAt: '2026-12-10T23:01:00Z' };
    const operation = service.admit(principal, 'secret-a', input);
    expect(operation.expiresAt).toBe('2026-12-10T23:01:00.000Z');
    advance(60_500);
    expect(service.pending(host, 10)).toEqual([]);
    expect(
      service.admit(principal, 'secret-a', {
        ...input,
        expiresAt: operation.expiresAt,
      }).id
    ).toBe(operation.id);
    expect(() => service.reserve(host, operation.id, target)).toThrow(
      'operation_expired'
    );
  } finally {
    database.close();
  }
});

test('an aborted wait preserves admission and reports cancellation', async () => {
  const { service, database } = setup();
  try {
    const operation = service.admit(principal, 'secret-a', request);
    const controller = new AbortController();
    controller.abort();
    await expect(
      service.wait(principal, 'secret-a', operation.id, 1000, controller.signal)
    ).rejects.toThrow();
    expect(service.inspect(principal, 'secret-a', operation.id)).toEqual(
      operation
    );
  } finally {
    database.close();
  }
});

test('records final local denial before reservation without inventing a local message', async () => {
  const { service, database } = setup();
  try {
    const a = service.admit(principal, 'secret-a', request);
    const rejected = service.reject(host, a.id, 'authority_denied');
    expect(service.reject(host, a.id, 'authority_denied')).toEqual(rejected);
    expect(service.pending(host, 10)).toEqual([]);
    expect(() => service.reserve(host, a.id, target)).toThrow(
      'operation_rejected'
    );
    expect(await service.wait(principal, 'secret-a', a.id, 1000)).toMatchObject(
      {
        receipt: {
          providerReceipt: null,
          rejection: { reason: 'authority_denied' },
        },
        timedOut: false,
      }
    );
    const b = service.admit(principal, 'secret-a', {
      ...request,
      operationKey: 'work-b',
    });
    service.reserve(host, b.id, target);
    expect(() => service.reject(host, b.id, 'authority_denied')).toThrow(
      'operation_reserved'
    );
  } finally {
    database.close();
  }
});

test('an unreturnable reply ends an accepted operation for the waiting caller', async () => {
  const { service, database } = setup();
  try {
    const operation = service.admit(principal, 'secret-a', request);
    service.reserve(host, operation.id, target);
    expect(() => service.reject(host, operation.id, 'reply_too_large')).toThrow(
      'reply_lineage_mismatch'
    );
    service.recordReceipt(host, operation.id, {
      localMessageId: operation.id,
      receiptReference: 'attempt',
      state: 'accepted',
    });
    const ended = service.reject(host, operation.id, 'reply_too_large');
    expect(service.reject(host, operation.id, 'reply_too_large')).toEqual(
      ended
    );
    expect(
      await service.wait(principal, 'secret-a', operation.id, 1000)
    ).toMatchObject({
      receipt: {
        providerReceipt: { state: 'accepted' },
        rejection: { reason: 'reply_too_large' },
        reply: null,
      },
      timedOut: false,
    });
    expect(() =>
      service.recordReply(host, operation.id, {
        body: 'late',
        localReplyId: 'late-reply',
        replyToLocalMessageId: operation.id,
      })
    ).toThrow('operation_rejected');

    const answered = service.admit(principal, 'secret-a', {
      ...request,
      operationKey: 'answered',
    });
    service.reserve(host, answered.id, target);
    service.recordReceipt(host, answered.id, {
      localMessageId: answered.id,
      receiptReference: 'attempt-2',
      state: 'accepted',
    });
    service.recordReply(host, answered.id, {
      body: 'ok',
      localReplyId: 'reply-2',
      replyToLocalMessageId: answered.id,
    });
    expect(() => service.reject(host, answered.id, 'reply_too_large')).toThrow(
      'reply_conflict'
    );
  } finally {
    database.close();
  }
});

test('a recovered reservation accepts the earlier result but permits no submission', () => {
  const { database, service } = setup();
  try {
    const { id } = service.admit(principal, 'secret-a', request);
    expect(() =>
      service.recoverReservation(host, id, { ...target, id: 'other' })
    ).toThrow('target_changed');
    expect(
      service.recoverReservation(host, id, target).reservedAt
    ).not.toBeNull();
    expect(service.claimSubmission(host, id, 'process-a').claimed).toBe(false);
    expect(
      service.recordReceipt(host, id, {
        localMessageId: 'local-1',
        receiptReference: 'native-1',
        state: 'accepted',
      }).providerReceipt?.state
    ).toBe('accepted');
  } finally {
    database.close();
  }
});
