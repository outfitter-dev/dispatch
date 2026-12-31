import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { setup } from '../../../__tests__/local-correspondence-fixture.js';
import { createStationControl } from '../../../src/hosted/station-control.js';
import { createStudioDirectorySource } from '../../../src/hosted/directory-source.js';
import {
  acceptDirectorySnapshot,
  resolveDirectoryTarget,
} from '../../../src/hosted/directory.js';
import { rehearse } from './report.js';
import type { RecordFault } from './report.js';

const bindingChanges = async (record: RecordFault) => {
  const f = setup();
  try {
    const envelope = f.request('A');
    const { id, target } = envelope.receipt;
    const { actorId, grantId, tenantId } = envelope;
    const scope = { actorId, grantId, tenantId };
    const authority = { ...f.host, grants: [{ actorId, grantId }] };
    const source = createStudioDirectorySource(f.identity, {
      ...f.host,
      contractHash: target.contractHash,
    });
    source.enroll({
      actorId,
      conversationId: target.id,
      expectedGeneration: target.bindingGeneration,
      grantId,
      label: 'Synthetic',
      operatorReference: 'fixture',
    });
    const now = Date.now();
    const snapshot = source.publish(now);
    const publication = acceptDirectorySnapshot(null, snapshot, authority, now);
    const resolve = (time: number) =>
      resolveDirectoryTarget(
        [publication],
        [authority],
        scope,
        target.id,
        time,
        300_000
      );
    assert.equal(resolve(now).id, target.id);
    assert.throws(() => resolve(now + 300_000), /directory_target_unavailable/);
    record({
      diagnostic: 'unavailable',
      fault: 'stale-snapshot',
      lastProven: 'route_refused',
      operationId: null,
      receipt: 'none',
    });
    const binding = f.identity.currentBinding(target.id).unwrap();
    assert.ok(binding);
    f.identity
      .bindRuntime({
        authority: 'manage',
        conversationId: target.id,
        expectedGeneration: target.bindingGeneration,
        hostId: f.host.hostId,
        nativeConversationId: binding.nativeConversationId,
        profileKey: binding.profileKey,
        provider: binding.provider,
        renewGeneration: true,
      })
      .unwrap();
    assert.equal(source.preview().omitted, 1);
    const rejected = await f.adapter.admit(envelope);
    assert.equal(rejected.state, 'rejected');
    const reason = f.inspect(id).rejection?.reason;
    assert.equal(reason, 'target_changed');
    assert.equal(f.controls.nativeCalls, 0);
    record({
      diagnostic: reason,
      fault: 'generation-change',
      lastProven: 'no_submission',
      operationId: id,
      receipt: 'rejected',
    });
  } finally {
    f.close();
  }
};

const stationRecovery = async (record: RecordFault) => {
  const f = setup();
  const witness = new Database(':memory:');
  try {
    // This origin only identifies the independent checkpoint. No client is started.
    const control = createStationControl(witness, {
      gatewayOrigin: 'https://relay.example.test',
      host: f.host,
    });
    await control.enroll(f.database);
    control.enable();
    const restore = f.backUpHost();
    const run = await control.begin(f.database);
    f.controls.ingressEnabled = run.enabled;
    const pending = f.request('A');
    const { receipt } = pending;
    const admission = await f.adapter.admit(pending);
    assert.equal(admission.state, 'admitted');
    f.controls.duringAuthorization = () => {
      if (f.controls.authorizationCalls === 2) {
        control.disable();
      }
    };
    await f.adapter.flush();
    assert.equal(f.controls.authorizationCalls, 2);
    assert.equal(f.controls.nativeCalls, 0);
    assert.equal(run.enabled(), false);
    await assert.rejects(f.adapter.admit(f.request('B')), /host_unavailable/);
    await run.finish();
    await assert.rejects(control.begin(f.database), /ingress_disabled/);
    record({
      diagnostic: 'ingress_disabled',
      fault: 'disable',
      lastProven: 'no_submission',
      operationId: receipt.id,
      receipt: 'admitted',
    });
    f.controls.claimUnavailable = true;
    const local = f.inbox.send({
      activation: 'inbox_only',
      body: 'local-only',
      hostId: f.host.hostId,
      idempotencyKey: 'offline',
      recipientReference: f.recipient.id,
      senderActorId: f.senders.A.id,
    });
    assert.ok(local.isOk());
    assert.equal(f.controls.nativeCalls, 0);
    record({
      diagnostic: 'stored',
      fault: 'independent-inbox',
      lastProven: 'local_inbox',
      operationId: null,
      receipt: 'local',
    });
    control.enable();
    restore();
    const before = f.database.serialize();
    await assert.rejects(control.begin(f.database), /continuity_unavailable/);
    assert.deepEqual(f.database.serialize(), before);
    assert.equal(f.controls.nativeCalls, 0);
    record({
      diagnostic: 'continuity_unavailable',
      fault: 'backup-restore',
      lastProven: 'no_restored_write',
      operationId: receipt.id,
      receipt: 'fenced',
    });
  } finally {
    witness.close();
    f.close();
  }
};

const interrupt = async (record: RecordFault) => {
  const f = setup();
  try {
    const first = f.request('A');
    const { id } = first.receipt;
    await f.adapter.admit(first);
    f.controls.nativeThrowRemaining = 1;
    f.controls.receiptFailures = 1;
    await f.adapter.flush();
    assert.equal(f.controls.nativeCalls, 1);
    assert.equal(f.inspect(id).providerReceipt, null);
    const restarted = f.reopen();
    await restarted.flush();
    const state = f.inspect(id).providerReceipt?.state;
    assert.equal(state, 'unknown');
    assert.equal(f.controls.nativeCalls, 1);
    record({
      diagnostic: state,
      fault: 'submission-disconnect',
      lastProven: 'single_attempt',
      operationId: id,
      receipt: state,
    });
    const held = f.request('B');
    const admission = await restarted.admit(held);
    assert.equal(admission.state, 'held');
    record({
      diagnostic: admission.state,
      fault: 'recipient-hold',
      lastProven: 'no_resubmission',
      operationId: held.receipt.id,
      receipt: 'held',
    });
    const sibling = f.request('A', 'independent', f.addRecipient().id, 'fresh');
    const fresh = await restarted.admit(sibling);
    assert.equal(fresh.state, 'admitted');
    await restarted.flush();
    assert.equal(f.controls.nativeCalls, 2);
    assert.equal(f.inspect(id).providerReceipt?.state, 'unknown');
    assert.equal(f.inspect(held.receipt.id).providerReceipt, null);
    const result = f.inspect(sibling.receipt.id).providerReceipt?.state;
    assert.equal(result, 'accepted');
    record({
      diagnostic: result,
      fault: 'fresh-operation',
      lastProven: 'simulated_acceptance',
      operationId: sibling.receipt.id,
      receipt: 'simulated',
    });
  } finally {
    f.close();
  }
};

await rehearse('studio', async (record) => {
  await bindingChanges(record);
  await stationRecovery(record);
  await interrupt(record);
});
