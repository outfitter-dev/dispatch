import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import {
  createContinuityGate,
  openContinuityWitness,
} from '../src/hosted/continuity.js';
import { setup } from './local-correspondence-fixture.js';

const pair = () => {
  const data = new Database(':memory:');
  const external = new Database(':memory:');
  const witness = openContinuityWitness(external);
  const gate = (database = data) =>
    createContinuityGate(database, 'staging', witness.exchange);
  return {
    close() {
      data.close();
      external.close();
    },
    data,
    external,
    gate,
    witness,
  };
};

test('an older gateway backup before first admission cannot admit the same key a second time', async () => {
  const f = setup();
  const external = new Database(':memory:');
  const witness = openContinuityWitness(external);
  const gateway = () =>
    createContinuityGate(f.remoteDatabase, 'fixture', witness.exchange);
  try {
    const gate = gateway();
    await gate.enroll();
    const restore = f.backUpRemote();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const retry = () =>
      f.request('A', 'synthetic', f.recipient.id, 'lost-key', {}, expiresAt);
    const envelope = await gate.run(retry);
    await gate.run(async () => {
      await f.adapter.admit(envelope);
      await f.adapter.flush();
    });
    expect(f.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
    restore();
    await expect(gateway().run(retry)).rejects.toThrow(
      'continuity_unavailable'
    );
    expect(f.pending()).toHaveLength(0);
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    external.close();
    f.close();
  }
});

test('a snapshot inside a running session stays fenced even after a clean closing seal', async () => {
  const f = pair();
  try {
    const gate = f.gate();
    await gate.enroll();
    const release = Promise.withResolvers<null>();
    const active = Promise.withResolvers<null>();
    const run = gate.run(async () => {
      active.resolve(null);
      await release.promise;
    });
    await active.promise;
    const copy = Database.deserialize(f.data.serialize());
    try {
      const stale = f.gate(copy);
      await expect(stale.run(() => 1)).rejects.toThrow(
        'continuity_unavailable'
      );
      await expect(f.gate().run(() => 1)).rejects.toThrow(
        'continuity_unavailable'
      );
      expect(await gate.run(() => 2)).toBe(2);
      release.resolve(null);
      await run;
      await expect(f.gate(copy).run(() => 1)).rejects.toThrow(
        'continuity_unavailable'
      );
      expect(await f.gate().run(() => 3)).toBe(3);
    } finally {
      release.resolve(null);
      await run;
      copy.close();
    }
  } finally {
    f.close();
  }
});

test('a missing witness, old schema or interrupted replacement cannot silently re-enroll', async () => {
  const f = pair();
  const missing = new Database(':memory:');
  try {
    const gate = f.gate();
    await expect(gate.run(() => 1)).rejects.toThrow('continuity_unavailable');
    await gate.enroll();
    await expect(gate.enroll()).rejects.toThrow('continuity_unavailable');
    const orphan = createContinuityGate(
      f.data,
      'staging',
      openContinuityWitness(missing).exchange
    );
    await expect(orphan.run(() => 1)).rejects.toThrow('continuity_unavailable');
    await expect(orphan.enroll()).rejects.toThrow('continuity_unavailable');
    f.data.run('ALTER TABLE hosted_continuity RENAME TO incomplete_migration');
    await expect(f.gate().run(() => 1)).rejects.toThrow(
      'continuity_unavailable'
    );
    await expect(f.gate().enroll()).rejects.toThrow('continuity_unavailable');
  } finally {
    missing.close();
    f.close();
  }
});

test('lost acquisition and an interrupted seal fail closed without retrying the work', async () => {
  for (const failure of ['claim', 'seal']) {
    const f = pair();
    try {
      await f.gate().enroll();
      let calls = 0;
      const gate = createContinuityGate(f.data, 'staging', (change) => {
        if (change.action === 'seal' && failure === 'seal') {
          throw new Error('offline');
        }
        f.witness.exchange(change);
        if (failure === 'claim') {
          throw new Error('lost_answer');
        }
      });
      await expect(
        gate.run(() => {
          calls += 1;
        })
      ).rejects.toThrow('continuity_unavailable');
      expect(calls).toBe(failure === 'claim' ? 0 : 1);
      await expect(f.gate().run(() => 1)).rejects.toThrow(
        'continuity_unavailable'
      );
    } finally {
      f.close();
    }
  }
});

test('a failed local seal cannot certify a subsequent restart', async () => {
  const f = pair();
  try {
    const gate = f.gate();
    await gate.enroll();
    f.data.run(
      "CREATE TRIGGER no_seal BEFORE UPDATE ON hosted_continuity BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    );
    await expect(gate.run(() => 1)).rejects.toThrow('continuity_unavailable');
    f.data.run('DROP TRIGGER no_seal');
    await expect(f.gate().run(() => 2)).rejects.toThrow(
      'continuity_unavailable'
    );
  } finally {
    f.close();
  }
});

test('a work arrival in the same tick as the final return waits for the previous witness seal', async () => {
  const f = pair();
  const release = Promise.withResolvers<null>();
  const started = Promise.withResolvers<null>();
  const ready = Promise.withResolvers<null>();
  const done = Promise.withResolvers<null>();
  try {
    await f.gate().enroll();
    const gate = createContinuityGate(f.data, 'staging', async (change) => {
      if (change.action === 'seal') {
        started.resolve(null);
        await release.promise;
      }
      f.witness.exchange(change);
    });
    const first = gate.run(() => {
      ready.resolve(null);
      return done.promise;
    });
    await ready.promise;
    done.resolve(null);
    let calls = 0;
    const next = gate.run(() => {
      calls += 1;
      return 2;
    });
    const outcomes = Promise.allSettled([first, next]);
    await started.promise;
    await Bun.sleep(1);
    expect(calls).toBe(0);
    release.resolve(null);
    expect(await outcomes).toEqual([
      { status: 'fulfilled', value: null },
      { status: 'fulfilled', value: 2 },
    ]);
    expect(calls).toBe(1);
  } finally {
    release.resolve(null);
    f.close();
  }
});
