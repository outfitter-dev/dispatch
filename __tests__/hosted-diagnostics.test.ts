import { expect, test } from 'bun:test';
import { gatewayDiagnostics } from '../fixtures/quiet-staging/diagnostics.js';
import { HOST_LEASE_MS } from '../src/hosted/host-wire.js';
import {
  caller,
  recipient,
  relayFixture,
  station,
} from './hosted-relay-fixture.js';

test('an observer cannot renew, disclose or take over a station lease', async () => {
  const f = relayFixture();
  try {
    const observe = () => f.relay.observe(station);
    expect(observe()).toEqual({ lease: 'absent' });
    const owner = f.connect();
    expect(observe()).toEqual({ lease: 'negotiating' });
    await owner.resume();
    expect(observe()).toEqual({
      awaitingAdmission: false,
      lastConfirmedAgeMs: 0,
      lease: 'current',
    });
    expect(f.relay.observe({ ...station, incarnation: 'replacement' })).toEqual(
      { lease: 'absent' }
    );
    f.request('private');
    f.relay.notify(station);
    expect(observe()).toEqual({
      awaitingAdmission: true,
      lastConfirmedAgeMs: 0,
      lease: 'current',
    });
    const before = owner.frames.length;
    f.advance(HOST_LEASE_MS - 1);
    expect(observe()).toMatchObject({
      lastConfirmedAgeMs: HOST_LEASE_MS - 1,
      lease: 'current',
    });
    f.advance(1);
    expect(observe()).toEqual({ lease: 'expired' });
    expect(owner.frames).toHaveLength(before);
    expect(owner.closed).toEqual([]);
    const next = f.connect();
    await next.resume();
    f.rotate();
    expect(observe()).toEqual({ lease: 'unavailable' });
  } finally {
    f.database.close();
  }
});

test('a burst of reconnects keeps one owner and one outstanding delivery across a lease expiry', async () => {
  const f = relayFixture(120_000);
  try {
    const owner = f.connect();
    await owner.resume();
    const operation = f.request('burst', caller.grantId, 90_000);
    f.relay.notify(station);
    const burst = async () => {
      const attempts = await Promise.allSettled(
        Array.from({ length: 64 }, () => Promise.resolve().then(f.connect))
      );
      for (const result of attempts) {
        if (result.status === 'rejected') {
          expect(result.reason.message).toBe('host_already_connected');
        }
      }
      return attempts.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : []
      );
    };
    expect(await burst()).toHaveLength(0);
    expect(owner.frames).toHaveLength(1);
    expect(owner.closed).toHaveLength(0);
    expect(f.relay.observe(station)).toMatchObject({
      awaitingAdmission: true,
      lease: 'current',
    });
    f.advance(HOST_LEASE_MS);
    const accepted = await burst();
    expect(accepted).toHaveLength(1);
    const [replacement] = accepted;
    if (!replacement) {
      throw new Error('missing_owner');
    }
    await replacement.resume();
    owner.receive({ type: 'ping' });
    owner.connection.close();
    f.relay.notify(station);
    expect(owner.closed).toHaveLength(1);
    expect(replacement.frames).toHaveLength(1);
    expect(replacement.frames[0]).toMatchObject({
      envelope: { receipt: { id: operation.id } },
      type: 'delivery',
    });
    expect(f.relay.observe(station)).toMatchObject({
      awaitingAdmission: true,
      lease: 'current',
    });
    expect(await burst()).toHaveLength(0);
  } finally {
    f.database.close();
  }
});

test('operator counts respect host scope, expiry, missing receipts and the result window', () => {
  const f = relayFixture();
  try {
    const read = (host = station) =>
      gatewayDiagnostics({
        authorities: [{ ...host, grants: [] }],
        credentials: [],
        database: f.database,
        grants: [],
        now: f.now(),
        observe: f.relay.observe,
        publication: () => null,
      }).stations[0]?.backlog;
    const empty = {
      oldestQueuedAgeMs: null,
      queued: 0,
      reserved: 0,
      unknownReceipts: 0,
    };
    const oldest = f.request('oldest');
    f.advance(478);
    const later = f.request('later');
    expect(read()).toEqual({ ...empty, oldestQueuedAgeMs: 478, queued: 2 });
    expect(read({ ...station, incarnation: 'elsewhere' })).toEqual(empty);
    expect(read({ ...station, tenantId: 'elsewhere' })).toEqual(empty);
    f.mailbox.reserve(station, oldest.id, recipient);
    expect(read()).toEqual({
      ...empty,
      oldestQueuedAgeMs: 0,
      queued: 1,
      reserved: 1,
    });
    f.mailbox.recordReceipt(station, oldest.id, {
      localMessageId: 'hidden',
      receiptReference: 'hidden',
      state: 'unknown',
    });
    f.mailbox.reject(station, oldest.id, 'reply_too_large');
    f.mailbox.reject(station, f.request('denied').id, 'authority_denied');
    expect(read()).toEqual({
      ...empty,
      oldestQueuedAgeMs: 0,
      queued: 1,
      unknownReceipts: 1,
    });
    f.mailbox.reserve(station, later.id, recipient);
    f.request('ttl');
    f.advance(10_000);
    expect(read()).toEqual({ ...empty, reserved: 1, unknownReceipts: 1 });
    f.advance(86_400_000);
    expect(read()).toEqual(empty);
    f.mailbox.purgeExpired();
    expect(read()).toEqual(empty);
  } finally {
    f.database.close();
  }
});

test('the gateway separates grant, directory, credential and socket evidence without returning private fields', async () => {
  const f = relayFixture(900_000);
  try {
    const host = {
      ...station,
      grants: [{ actorId: caller.actorId, grantId: caller.grantId }],
    };
    const credential = {
      expiresAt: f.now() + 600_000,
      host: station,
      tokenHash: 'b'.repeat(64),
    };
    const grant = {
      ...caller,
      active: true,
      clientId: 'hidden-client',
      scopes: ['dispatch:inventory:read'],
      subject: 'hidden-user',
    };
    const snapshot = {
      ...station,
      entries: [
        {
          actorId: caller.actorId,
          bindingGeneration: 1,
          contractHash: 'a'.repeat(64),
          grantId: caller.grantId,
          id: 'private-conversation',
          label: 'private-label',
          routeFingerprint: 'c'.repeat(64),
          state: 'active' as const,
          tenantId: caller.tenantId,
        },
      ],
      generatedAt: f.now(),
      sequence: 1,
    };
    const publication = { receivedAt: f.now(), snapshot };
    const observe = (credentials = [credential], grants = [grant]) =>
      gatewayDiagnostics({
        authorities: [host],
        credentials,
        database: f.database,
        grants,
        now: f.now(),
        observe: f.relay.observe,
        publication: () => publication,
      });
    expect(observe()).toEqual({
      activeGrants: 1,
      observedAt: f.now(),
      observer: 'gateway',
      partial: false,
      stations: [
        {
          activeGrants: 1,
          backlog: {
            oldestQueuedAgeMs: null,
            queued: 0,
            reserved: 0,
            unknownReceipts: 0,
          },
          credential: 'current',
          directory: 'fresh',
          lease: 'absent',
          publicationAgeMs: 0,
          publishedEntries: 1,
          slot: 0,
        },
      ],
    });
    const owner = f.connect();
    await owner.resume();
    expect(observe().stations[0]).toMatchObject({
      directory: 'fresh',
      lease: 'current',
    });
    expect(observe([], []).stations[0]).toMatchObject({
      activeGrants: 0,
      credential: 'missing',
      lease: 'unavailable',
    });
    expect(observe([credential, credential]).stations[0]?.credential).toBe(
      'ambiguous'
    );
    expect(
      observe([credential], [{ ...grant, active: false }]).activeGrants
    ).toBe(0);
    publication.receivedAt += 1;
    expect(observe().stations[0]?.directory).toBe('stale');
    f.advance(300_000);
    expect(observe().stations[0]).toMatchObject({
      directory: 'stale',
      lease: 'expired',
    });
    f.advance(300_000);
    expect(observe().stations[0]?.credential).toBe('expired');
    expect(JSON.stringify(observe())).not.toContain('private');
    const partial = gatewayDiagnostics({
      authorities: Array.from({ length: 101 }, (_, i) => ({
        ...host,
        incarnation: String(i),
      })),
      credentials: [],
      database: f.database,
      grants: [],
      now: f.now(),
      observe: f.relay.observe,
      publication: () => null,
    });
    expect(partial.partial).toBe(true);
    expect(partial.stations).toHaveLength(100);
    expect(partial.stations[0]).toMatchObject({
      directory: 'missing',
      publicationAgeMs: null,
    });
  } finally {
    f.database.close();
  }
});
