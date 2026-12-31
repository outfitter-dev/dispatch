import assert from 'node:assert/strict';
import {
  caller,
  recipient,
  relayFixture,
  station,
} from '../../../__tests__/hosted-relay-fixture.js';
import { openHostQueue } from '../../../src/hosted/host-queue.js';
import { HOST_LEASE_MS } from '../../../src/hosted/host-wire.js';
import { rehearse } from './report.js';
import type { RecordFault } from './report.js';

const saturation = (record: RecordFault) => {
  const f = relayFixture();
  try {
    const first = f.request('first');
    for (let i = 1; i < 32; i += 1) {
      f.request(`pending-${i}`);
    }
    assert.throws(() => f.request('overflow'), /mailbox_full/);
    assert.equal(f.request('first').id, first.id);
    const other = f.request('sibling', 'sibling');
    assert.notEqual(other.id, first.id);
    record({
      diagnostic: 'mailbox_full',
      fault: 'quota',
      lastProven: 'sibling_admitted',
      operationId: first.id,
      receipt: 'deduplicated',
    });
  } finally {
    f.database.close();
  }
};

await rehearse('mini', async (record) => {
  const day = 86_400_000;
  const f = relayFixture(day * 2);
  try {
    const { id } = f.request('asleep', caller.grantId, HOST_LEASE_MS);
    const wrong = { ...station, hostId: 'other' };
    assert.throws(
      () => f.mailbox.reserve(wrong, id, recipient),
      /operation_unavailable/
    );
    assert.deepEqual(f.mailbox.pending(wrong, 1), []);
    record({
      diagnostic: 'operation_unavailable',
      fault: 'wrong-host',
      lastProven: 'wrong_host_denied',
      operationId: id,
      receipt: 'unreserved',
    });
    f.relay.notify(station);
    const sleeping = f.relay.observe(station);
    assert.equal(sleeping.lease, 'absent');
    assert.equal(f.mailbox.pending(station, 1)[0]?.receipt.id, id);
    record({
      diagnostic: sleeping.lease,
      fault: 'named-host-asleep',
      lastProven: 'gateway_admission',
      operationId: id,
      receipt: 'queued',
    });

    const first = f.connect();
    await first.resume();
    assert.equal(first.frames[0]?.type, 'delivery');
    // No admission acknowledgment. Expire both deadlines on the fixture clock.
    f.advance(HOST_LEASE_MS);
    const expired = f.relay.observe(station);
    assert.equal(expired.lease, 'expired');
    const publish = (headers: Record<string, string>) =>
      f.relay.fetch(
        new Request(new URL('directory', f.url), {
          body: '{}',
          headers,
          method: 'POST',
        })
      );
    const lost = await publish(first.headers);
    assert.equal(lost.status, 503);
    record({
      diagnostic: expired.lease,
      fault: 'lease-expiry',
      lastProven: 'lease_refused',
      operationId: id,
      receipt: 'unacknowledged',
    });

    const next = f.connect();
    await next.resume();
    const [frame] = next.frames;
    assert.ok(frame?.type === 'reconcile');
    assert.equal(frame.operationId, id);
    assert.ok(!('envelope' in frame));
    assert.throws(
      () => f.mailbox.reserve(station, id, recipient),
      /operation_expired/
    );
    record({
      diagnostic: frame.type,
      fault: 'ttl-expiry',
      lastProven: 'no_payload_replay',
      operationId: id,
      receipt: 'expired',
    });

    f.rotate();
    const revoked = await publish(next.headers);
    assert.equal(revoked.status, 401);
    record({
      diagnostic: 'denied',
      fault: 'revoked-credential',
      lastProven: 'old_credential_refused',
      operationId: id,
      receipt: 'unchanged',
    });
    f.advance(day);
    assert.equal(f.mailbox.purgeExpired(), 1);
    const current = f.request('after-recovery');
    const online = f.connect();
    await online.resume();
    const queue = openHostQueue(f.database, station, f.now);
    assert.throws(() => queue.events('missing'), /operation_unavailable/);
    const snapshot = queue.events(id);
    assert.equal(snapshot.status, 'cursor_expired');
    assert.deepEqual(
      snapshot.events.map((row) => row.operationId),
      [current.id]
    );
    assert.equal(snapshot.watermark, 2);
    record({
      diagnostic: snapshot.status,
      fault: 'lost-cursor',
      lastProven: 'snapshot_recovered',
      operationId: id,
      receipt: 'result_expired',
    });
    const [delivery] = online.frames;
    assert.ok(delivery?.type === 'delivery');
    assert.equal(delivery.envelope.receipt.id, current.id);
    assert.equal(online.frames.length, 1);
    record({
      diagnostic: delivery.type,
      fault: 'fresh-delivery',
      lastProven: 'station_received',
      operationId: current.id,
      receipt: 'queued',
    });
  } finally {
    f.database.close();
  }
  saturation(record);
});
