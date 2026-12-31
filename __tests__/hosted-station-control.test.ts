import { createLocalCorrespondenceStore } from '../src/hosted/local-correspondence-store.js';
import { claimLocalHostOwner } from '../src/hosted/host-owner.js';
import { startConfiguredCorrespondenceHost } from '../src/hosted/configured-host.js';
import { hostScope } from '../src/hosted/host-auth.js';
import { mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import { createStationControl } from '../src/hosted/station-control.js';
import { setup } from './local-correspondence-fixture.js';

const station = (nativeBoundary = false) => {
  const f = setup(nativeBoundary);
  const external = new Database(':memory:');
  const input = { gatewayOrigin: 'http://127.0.0.1:1', host: f.host };
  const control = createStationControl(external, input);
  return {
    close() {
      external.close();
      f.close();
    },
    control,
    external,
    f,
    input,
  };
};

test('enrollment starts disabled and cannot share state with identity, another origin or incarnation', async () => {
  const t = station();
  try {
    const { f, input, external, control } = t;
    const same = createStationControl(f.database, input);
    await expect(same.enroll(f.database)).rejects.toThrow(
      'independent_control_required'
    );
    await expect(control.begin(f.database)).rejects.toThrow('ingress_disabled');
    await control.enroll(f.database);
    expect(control.status()).toEqual({
      checkpoint: 'sealed',
      ingress: 'disabled',
    });
    await expect(control.begin(f.database)).rejects.toThrow('ingress_disabled');
    control.enable();
    const other = createStationControl(external, {
      ...input,
      gatewayOrigin: 'https://other.example.test',
    });
    const replacement = createStationControl(external, {
      ...input,
      host: { ...input.host, incarnation: 'replacement' },
    });
    expect(other.status().ingress).toBe('unavailable');
    expect(replacement.status().ingress).toBe('unavailable');
    const run = await control.begin(f.database);
    expect(run.enabled()).toBe(true);
    await expect(control.begin(f.database)).rejects.toThrow(
      'continuity_unavailable'
    );
    control.disable();
    expect(run.enabled()).toBe(false);
    expect(() => control.enable()).toThrow('station_not_sealed');
    await run.finish();
    expect(control.status()).toEqual({
      checkpoint: 'sealed',
      ingress: 'disabled',
    });
    control.enable();
    const next = await control.begin(f.database);
    expect(next.enabled()).toBe(true);
    await next.finish();
  } finally {
    t.close();
  }
});

test('host backup before admission and a copy of an active ledger cannot obtain a new startup claim', async () => {
  const t = station();
  try {
    const { f, control } = t;
    await control.enroll(f.database);
    control.enable();
    const restore = f.backUpHost();
    const run = await control.begin(f.database);
    const copy = Database.deserialize(f.database.serialize());
    try {
      await expect(control.begin(copy)).rejects.toThrow(
        'continuity_unavailable'
      );
    } finally {
      copy.close();
    }
    f.controls.ingressEnabled = run.enabled;
    const envelope = f.request('A');
    await f.adapter.admit(envelope);
    await f.adapter.flush();
    expect(f.controls.nativeCalls).toBe(1);
    await run.finish();
    restore();
    await expect(control.begin(f.database)).rejects.toThrow(
      'continuity_unavailable'
    );
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    t.close();
  }
});

test('disable during final authorization fences provider I/O and leaves local use independent', async () => {
  const t = station();
  try {
    const { f, control } = t;
    await control.enroll(f.database);
    control.enable();
    const run = await control.begin(f.database);
    f.controls.ingressEnabled = run.enabled;
    const envelope = f.request('A');
    const receipt = await f.adapter.admit(envelope);
    f.controls.duringAuthorization = () => {
      if (f.controls.authorizationCalls === 2) {
        control.disable();
      }
    };
    await f.adapter.flush();
    expect(f.controls.authorizationCalls).toBe(2);
    expect(f.controls.nativeCalls).toBe(0);
    expect(f.adapter.inspect(envelope.receipt.id)?.admission).toEqual(receipt);
    await expect(f.adapter.admit(f.request('B'))).rejects.toThrow(
      'host_unavailable'
    );
    await expect(f.adapter.flush()).rejects.toThrow('host_unavailable');
    expect(f.controls.authorizationCalls).toBe(2);
    f.controls.claimUnavailable = true;
    const local = f.inbox.send({
      activation: 'inbox_only',
      body: 'local-only',
      hostId: f.host.hostId,
      idempotencyKey: 'offline',
      recipientReference: f.recipient.id,
      senderActorId: f.senders.A.id,
    });
    expect(local.isOk()).toBe(true);
    expect(f.controls.nativeCalls).toBe(0);
    await run.finish();
    await expect(control.begin(f.database)).rejects.toThrow('ingress_disabled');
  } finally {
    t.close();
  }
});

test('disabling at the adapter preflight records rejection and permits later work after re-enabling', async () => {
  const t = station(true);
  try {
    const { f, control } = t;
    await control.enroll(f.database);
    control.enable();
    const run = await control.begin(f.database);
    f.controls.ingressEnabled = run.enabled;
    const message = f.request('A');
    const { receipt } = message;
    await f.adapter.admit(message);
    f.controls.duringAuthorization = () => {
      if (f.controls.authorizationCalls === 2) {
        control.disable();
      }
    };
    await f.adapter.flush();
    expect(f.actualNativeCalls()).toBe(0);
    expect(f.adapter.inspect(receipt.id)?.providerState).toBe('rejected');
    await run.finish();
    control.enable();
    const adapter = f.reopen();
    const next = await control.begin(f.database);
    f.controls.ingressEnabled = next.enabled;
    await adapter.flush();
    expect(f.inspect(receipt.id).providerReceipt?.state).toBe('rejected');
    const later = await adapter.admit(f.request('B'));
    expect(later.state).toBe('admitted');
    await adapter.flush();
    expect(f.actualNativeCalls()).toBe(1);
    await next.finish();
  } finally {
    t.close();
  }
});

test('a shutdown after provider invocation cannot downgrade lost evidence to rejection', async () => {
  const f = setup();
  try {
    const message = f.request('A');
    await f.adapter.admit(message);
    f.controls.nativeThrows = true;
    f.controls.duringNative = () => {
      f.controls.ingressEnabled = () => false;
    };
    await f.adapter.flush();
    expect(f.controls.nativeCalls).toBe(1);
    expect(f.adapter.inspect(message.receipt.id)?.providerState).toBe(
      'unknown'
    );
    f.controls.ingressEnabled = () => true;
    await f.reopen().flush();
    const later = await f.adapter.admit(f.request('B'));
    expect(later.state).toBe('held');
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    f.close();
  }
});

test('a failed rejection after disable cannot copy a new remote body into the ledger', async () => {
  const f = setup();
  try {
    const message = f.request('A');
    f.controls.allowLocal = false;
    f.controls.rejectFailures = 1;
    f.controls.duringReject = () => {
      f.controls.ingressEnabled = () => false;
    };
    await expect(f.adapter.admit(message)).rejects.toThrow('host_unavailable');
    expect(f.controls.rejectAttempts).toBe(1);
    expect(f.adapter.inspect(message.receipt.id)).toBeNull();
    expect(f.inbox.listInbox(f.recipient.id).unwrap()).toHaveLength(0);
  } finally {
    f.close();
  }
});

test('a copied enabled control cannot bypass a later offline disable on restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-control-copy-'));
  const db = new Database(join(root, 'control.sqlite'));
  const f = setup();
  try {
    const input = { gatewayOrigin: 'http://127.0.0.1:1', host: f.host };
    const control = createStationControl(db, input);
    await control.enroll(f.database);
    control.enable();
    const path = join(root, 'copy.sqlite');
    db.run('VACUUM INTO ?', [path]);
    control.disable();
    const copy = new Database(path);
    try {
      const restored = createStationControl(copy, input);
      expect(restored.status().ingress).toBe('unavailable');
      await expect(restored.begin(f.database)).rejects.toThrow(
        'ingress_disabled'
      );
      expect(() => restored.enable()).toThrow('station_not_sealed');
      expect(control.status().ingress).toBe('disabled');
    } finally {
      copy.close();
    }
  } finally {
    db.close();
    f.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test('an uncheckpointed legacy ledger with a prior admission needs a new incarnation', async () => {
  const t = station();
  try {
    const envelope = t.f.request('A');
    await t.f.adapter.admit(envelope);
    await expect(t.control.enroll(t.f.database)).rejects.toThrow(
      'new_incarnation_required'
    );
    const fresh = createStationControl(t.external, {
      ...t.input,
      host: { ...t.input.host, incarnation: 'replacement' },
    });
    await fresh.enroll(t.f.database);
    expect(fresh.status().ingress).toBe('disabled');
  } finally {
    t.close();
  }
});

test('an open process loses authority if the external checkpoint is removed from its configured path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-disabled-'));
  const path = join(root, 'control.sqlite');
  const db = new Database(path);
  const f = setup();
  try {
    const control = createStationControl(db, {
      gatewayOrigin: 'http://127.0.0.1:1',
      host: f.host,
    });
    await control.enroll(f.database);
    control.enable();
    const run = await control.begin(f.database);
    expect(run.enabled()).toBe(true);
    const retired = join(root, 'retired.sqlite');
    renameSync(path, retired);
    expect(run.enabled()).toBe(false);
    expect(control.status().ingress).toBe('unavailable');
    symlinkSync(retired, path);
    expect(run.enabled()).toBe(false);
    await expect(run.finish()).rejects.toThrow('continuity_unavailable');
    // macOS SQLite invalidates the handle after a rename.
    const original = new Database(retired, { readonly: true });
    try {
      expect(original.query('SELECT phase FROM hosted_witness').get()).toEqual({
        phase: 'active',
      });
    } finally {
      original.close();
    }
  } finally {
    db.close();
    f.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test('a recipient hold crosses a replacement while the replacement cannot read prior results', async () => {
  const f = setup();
  try {
    const envelope = f.request('A');
    const admitted = await f.adapter.admit(envelope);
    f.controls.nativeThrowRemaining = 1;
    await f.adapter.flush();
    expect(f.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
    const replacement = createLocalCorrespondenceStore(
      f.database,
      hostScope({ ...f.host, incarnation: 'new' })
    );
    expect(replacement.find(envelope.receipt.id)).toBeNull();
    expect(replacement.hasEarlierUncertain(f.recipient.id)).toBe(true);
    expect(replacement.hasEarlierUncertain(f.addRecipient().id)).toBe(false);
    f.inbox
      .reply({
        body: 'received',
        idempotencyKey: 'local-only',
        messageId: admitted.localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'synthetic' },
        recipientActorId: f.recipient.id,
      })
      .unwrap();
    expect(replacement.hasEarlierUncertain(f.recipient.id)).toBe(false);
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    f.close();
  }
});

test('a legacy process holding the identity must not consume the new station checkpoint', async () => {
  const t = station();
  try {
    const { f, input, external, control } = t;
    const release = claimLocalHostOwner(f.database, f.host);
    release();
    await control.enroll(f.database);
    control.enable();
    const other = claimLocalHostOwner(f.database, f.host);
    try {
      await expect(
        startConfiguredCorrespondenceHost({
          configuration: {
            ...input,
            claudePath: '/unavailable',
            expectedContractHash: 'a'.repeat(64),
            senderMappings: [],
          },
          control: external,
          identity: f.identity,
          token: 'synthetic',
        })
      ).rejects.toThrow('host_already_running');
      expect(control.status().checkpoint).toBe('sealed');
    } finally {
      other();
    }
  } finally {
    t.close();
  }
});
