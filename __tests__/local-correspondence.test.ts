import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
import type {
  HostedCorrespondenceCaller,
  HostedCorrespondenceEnvelope,
} from '../src/hosted/correspondence-types.js';
import { createCorrespondenceNativeSubmit } from '../src/hosted/native-correspondence-submit.js';
import { createLocalCorrespondenceHost } from '../src/hosted/local-correspondence.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const contractHash = 'b'.repeat(64);
const routeFingerprint = 'a'.repeat(64);
const setup = (nativeBoundary = false) => {
  const directory = mkdtempSync(
    join(tmpdir(), 'dispatch-local-correspondence-')
  );
  const path = join(directory, 'local.sqlite');
  const counterPath = join(directory, 'native-calls');
  const codexPath = join(directory, 'codex');
  if (nativeBoundary) {
    writeFileSync(
      codexPath,
      `#!/usr/bin/env bun
import {appendFileSync} from 'node:fs';
const args=process.argv.slice(2);
if(args[0]!=='queue'||args[1]!=='--thread'||args[2]!=='01a17a2d-2548-76f1-911b-2e25786bd7bf'){process.exit(2);}
appendFileSync(${JSON.stringify(counterPath)},'call\\n');
console.log('Queued message 01a17a2d-7312-71f2-bb72-407e357b67af for thread 01a17a2d-2548-76f1-911b-2e25786bd7bf.');
`,
      { mode: 0o700 }
    );
  }

  let identity = openIdentityStore(path).unwrap();
  const localHost = identity.ensureHost({ name: 'test-host' }).unwrap();
  const host = {
    hostId: localHost.id,
    incarnation: 'studio-one',
    tenantId: 'tenant',
  };
  const register = (nativeConversationId: string) =>
    identity
      .registerConversation({
        hostId: host.hostId,
        nativeConversationId,
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap().conversation;
  const senders = {
    A: register('cloud-source-A'),
    B: register('cloud-source-B'),
  };
  const recipient = register('01a17a2d-2548-76f1-911b-2e25786bd7bf');
  identity
    .bindRuntime({
      authority: 'manage',
      conversationId: recipient.id,
      expectedGeneration: 0,
      hostId: host.hostId,
      nativeConversationId: '01a17a2d-2548-76f1-911b-2e25786bd7bf',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap();
  let inbox = new InboxStore(identity);
  const target = {
    bindingGeneration: 1,
    contractHash,
    hostId: host.hostId,
    hostIncarnation: host.incarnation,
    id: recipient.id,
    routeFingerprint,
  };
  const targets = new Map([[target.id, target]]);
  const remoteDatabase = new Database(':memory:');
  const remote = createHostedCorrespondence({
    database: remoteDatabase,
    resolveSender: (caller, capability) =>
      capability === 'cap' ? { conversationId: caller.sessionMarker } : null,
    resolveTarget: (_caller, id) => targets.get(id) ?? null,
  });
  const callers = new Map<string, HostedCorrespondenceCaller>();
  const controls = {
    allowLocal: true,
    allowRemote: true,
    authorizationCalls: 0,
    denyAuthorizationAt: 0,
    nativeCalls: 0,
    nativeThrowRemaining: 0,
    nativeThrows: false,
    receiptFailures: 0,
    rejectAttempts: 0,
    rejectFailures: 0,
    reserveDenied: false,
    reserveRetryable: false,
    revokeOnReserve: false,
    uploadAttempts: 0,
  };
  const gateway = {
    authorize(id: string) {
      controls.authorizationCalls += 1;
      const caller = callers.get(id);
      if (
        !caller ||
        !controls.allowRemote ||
        controls.authorizationCalls === controls.denyAuthorizationAt
      ) {
        return Promise.reject(new Error('authority_denied'));
      }
      remote.inspect(caller, 'cap', id);
      return Promise.resolve();
    },
    recordReceipt(
      id: string,
      receipt: Parameters<typeof remote.recordReceipt>[2]
    ) {
      controls.uploadAttempts += 1;
      if (controls.receiptFailures > 0) {
        controls.receiptFailures -= 1;
        return Promise.reject(new Error('offline'));
      }
      return Promise.resolve(remote.recordReceipt(host, id, receipt));
    },
    recordReply: (
      id: string,
      reply: Parameters<typeof remote.recordReply>[2]
    ) => Promise.resolve(remote.recordReply(host, id, reply)),
    reject(id: string, reason: Parameters<typeof remote.reject>[2]) {
      controls.rejectAttempts += 1;
      if (controls.rejectFailures > 0) {
        controls.rejectFailures -= 1;
        return Promise.reject(new Error('offline'));
      }
      return Promise.resolve(remote.reject(host, id, reason));
    },
    reserve(id: string, currentTarget: typeof target) {
      if (controls.reserveRetryable) {
        return Promise.reject(new Error('host_request_retryable'));
      }
      if (controls.reserveDenied) {
        return Promise.reject(new Error('host_request_rejected'));
      }
      const receipt = remote.reserve(host, id, currentTarget);
      if (controls.revokeOnReserve) {
        controls.allowLocal = false;
      }
      return Promise.resolve(receipt);
    },
  };
  const create = () =>
    createLocalCorrespondenceHost({
      expectedContractHash: contractHash,
      gateway,
      host,
      identity,
      inbox,
      resolveSender(envelope) {
        const label = envelope.actorId === 'actor-A' ? 'A' : 'B';
        return envelope.grantId === `grant-${label}` &&
          envelope.receipt.originConversationId === `source-${label}`
          ? senders[label].id
          : null;
      },
      resolveTarget(envelope) {
        return controls.allowLocal &&
          envelope.receipt.target.routeFingerprint === routeFingerprint
          ? identity.currentBinding(envelope.receipt.target.id).unwrap()
          : null;
      },
      submit: nativeBoundary
        ? createCorrespondenceNativeSubmit({
            claudePath: codexPath,
            codexPath,
            hostId: host.hostId,
            identity,
            inbox,
          })
        : async (input) => {
            const attempt = inbox
              .reserveAttempt({
                idempotencyKey: input.idempotencyKey,
                messageId: input.localMessageId,
                scope: input.attemptScope,
              })
              .unwrap();
            inbox.beginSubmission(attempt.id).unwrap();
            await input.assertCurrent();
            controls.nativeCalls += 1;
            if (controls.nativeThrows || controls.nativeThrowRemaining > 0) {
              controls.nativeThrowRemaining = Math.max(
                0,
                controls.nativeThrowRemaining - 1
              );
              inbox
                .recordUnknown({
                  attemptId: attempt.id,
                  reason: 'connection_lost',
                })
                .unwrap();
              throw new Error('ambiguous');
            }
            inbox
              .recordAcceptedPending({
                attemptId: attempt.id,
                receiptId: `native-${controls.nativeCalls}`,
              })
              .unwrap();
            return {
              localMessageId: input.localMessageId,
              receiptReference: attempt.id,
              state: 'accepted',
            };
          },
    });
  return {
    actualNativeCalls: () =>
      existsSync(counterPath)
        ? readFileSync(counterPath, 'utf-8').split('call').length - 1
        : 0,
    adapter: create(),
    addRecipient(
      nativeConversationId = '01a17a2d-2548-76f1-911b-2e25786bd7c0'
    ) {
      const other = register(nativeConversationId);
      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: other.id,
          expectedGeneration: 0,
          hostId: host.hostId,
          nativeConversationId,
          profileKey: 'default',
          provider: 'codex',
        })
        .unwrap();
      targets.set(other.id, { ...target, id: other.id });
      return other;
    },
    close() {
      identity.close();
      remoteDatabase.close();
      rmSync(directory, { force: true, recursive: true });
    },
    codexPath,
    controls,
    get database() {
      return identity.databaseConnection();
    },
    get identity() {
      return identity;
    },
    get inbox() {
      return inbox;
    },
    inspect(id: string) {
      const caller = callers.get(id);
      if (!caller) {
        throw new Error('missing_test_caller');
      }
      return remote.inspect(caller, 'cap', id);
    },
    recipient,
    reopen() {
      identity.close();
      identity = openIdentityStore(path).unwrap();
      inbox = new InboxStore(identity);
      this.adapter = create();
      return this.adapter;
    },
    request(
      label: 'A' | 'B',
      body = `payload-${label}`,
      targetId = recipient.id,
      operationKey = `operation-${label}`,
      frozen: Partial<typeof target> = {}
    ): HostedCorrespondenceEnvelope {
      const caller = {
        actorId: `actor-${label}`,
        grantId: `grant-${label}`,
        sessionMarker: `source-${label}`,
        tenantId: host.tenantId,
      };
      const enrolled = targets.get(targetId);
      if (enrolled) {
        targets.set(targetId, { ...enrolled, ...frozen });
      }
      const receipt = remote.admit(caller, 'cap', {
        body,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationKey,
        targetId,
      });
      if (enrolled) {
        targets.set(targetId, enrolled);
      }
      callers.set(receipt.id, caller);
      const envelope = remote
        .pending(host, 100)
        .find((value) => value.receipt.id === receipt.id);
      if (!envelope) {
        throw new Error('missing_test_envelope');
      }
      return envelope;
    },
    senders,
  };
};

test('local admission and inbox mapping commit together and replay after restart', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    context.database.run(
      "CREATE TRIGGER fail_host_mapping BEFORE INSERT ON hosted_local_correspondence BEGIN SELECT RAISE(ABORT,'test rollback'); END"
    );
    await expect(context.adapter.admit(envelope)).rejects.toThrow(
      'test rollback'
    );
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      0
    );
    context.database.run('DROP TRIGGER fail_host_mapping');
    const admitted = await context.adapter.admit(envelope);
    expect(admitted.state).toBe('admitted');
    expect(context.controls.nativeCalls).toBe(0);
    const attempts = context.inbox
      .listAttempts(admitted.localMessageId ?? '')
      .unwrap();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.status).toBe('reserved');
    const resumed = context.reopen();
    expect(await resumed.admit(envelope)).toEqual(admitted);
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      1
    );
    await expect(
      resumed.admit({
        ...envelope,
        receipt: { ...envelope.receipt, body: 'changed' },
      })
    ).rejects.toThrow('operation_conflict');
  } finally {
    context.close();
  }
});

test('completed native result survives lost upload and is never resubmitted', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    await context.adapter.admit(envelope);
    context.controls.receiptFailures = 1;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.adapter.inspect(envelope.receipt.id)?.lastError).toBe(
      'recovery_pending'
    );
    expect(context.inspect(envelope.receipt.id).providerReceipt).toBeNull();
    await context.reopen().flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.controls.uploadAttempts).toBe(2);
    expect(context.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
  } finally {
    context.close();
  }
});

test('local grant denial rejects before reservation and revocation prevents native work', async () => {
  const context = setup();
  try {
    const denied = context.request('A');
    context.controls.allowLocal = false;
    const deniedAdmission = await context.adapter.admit(denied);
    expect(deniedAdmission.state).toBe('rejected');
    expect(context.inspect(denied.receipt.id).reservedAt).toBeNull();
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      0
    );
    context.controls.allowLocal = true;
    const queued = context.request('B');
    await context.adapter.admit(queued);
    context.controls.allowRemote = false;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
    expect(context.inspect(queued.receipt.id).providerReceipt?.state).toBe(
      'rejected'
    );
  } finally {
    context.close();
  }
});

test('a request for another contract version ends before reservation while current work proceeds', async () => {
  const context = setup();
  try {
    const stale = context.request('A', 'payload-A', undefined, undefined, {
      contractHash: 'c'.repeat(64),
    });
    const refused = await context.adapter.admit(stale);
    expect(refused.state).toBe('rejected');
    expect(context.inspect(stale.receipt.id)).toMatchObject({
      rejection: { reason: 'contract_mismatch' },
      reservedAt: null,
    });
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      0
    );
    const current = await context.adapter.admit(context.request('B'));
    expect(current.state).toBe('admitted');
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
  } finally {
    context.close();
  }
});

test('a thread this host has no provider route for ends before reservation', async () => {
  const context = setup();
  try {
    const unroutable = context.addRecipient('not-a-codex-thread');
    const envelope = context.request('A', 'payload-A', unroutable.id);
    const refused = await context.adapter.admit(envelope);
    expect(refused.state).toBe('rejected');
    expect(context.inspect(envelope.receipt.id)).toMatchObject({
      rejection: { reason: 'provider_unavailable' },
      reservedAt: null,
    });
    expect(context.inbox.listInbox(unroutable.id).unwrap()).toHaveLength(0);
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
  } finally {
    context.close();
  }
});

test('ambiguous native work is held across restart and late exact reply is recoverable', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const admitted = await context.adapter.admit(envelope);
    context.controls.nativeThrows = true;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
    context.controls.nativeThrows = false;
    const resumed = context.reopen();
    context.inbox
      .reply({
        body: 'late-reply-A',
        idempotencyKey: 'reply-A',
        messageId: admitted.localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'test-worker' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    await resumed.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(envelope.receipt.id).reply?.body).toBe(
      'late-reply-A'
    );
  } finally {
    context.close();
  }
});

test('sibling messages upload only their exact local reply lineage', async () => {
  const context = setup();
  try {
    const a = context.request('A');
    const b = context.request('B');
    const admittedA = await context.adapter.admit(a);
    const admittedB = await context.adapter.admit(b);
    await context.adapter.flush();
    context.inbox
      .reply({
        body: 'reply-A',
        idempotencyKey: 'reply-A',
        messageId: admittedA.localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'test-worker' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    await context.adapter.flush();
    await context.adapter.flush();
    expect(context.inspect(a.receipt.id).reply?.body).toBe('reply-A');
    expect(context.inspect(b.receipt.id).reply).toBeNull();
    expect(context.inspect(a.receipt.id).reply?.replyToLocalMessageId).toEqual(
      admittedA.localMessageId ?? ''
    );
    expect(
      context.inspect(a.receipt.id).reply?.replyToLocalMessageId
    ).not.toEqual(admittedB.localMessageId ?? '');
  } finally {
    context.close();
  }
});

test('interrupted submitting state is reconciled without a fresh native call', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const admission = await context.adapter.admit(envelope);
    const [attempt] = context.inbox
      .listAttempts(admission.localMessageId ?? '')
      .unwrap();
    if (!attempt) {
      throw new Error('missing_test_attempt');
    }
    context.inbox.beginSubmission(attempt.id).unwrap();
    context.database.run(
      "UPDATE hosted_local_correspondence SET state='submitting' WHERE operation_id=?",
      [envelope.receipt.id]
    );
    await context.reopen().flush();
    expect(context.controls.nativeCalls).toBe(0);
    expect(context.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
    const next = await context.adapter.admit(context.request('B'));
    expect(next.state).toBe('held');
  } finally {
    context.close();
  }
});

test('revocation between remote reservation and local transaction creates a durable hold', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    context.controls.revokeOnReserve = true;
    const admission = await context.adapter.admit(envelope);
    expect(admission.state).toBe('held');
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      0
    );
    expect(context.adapter.inspect(envelope.receipt.id)?.lastError).toBe(
      'target_changed'
    );
    context.controls.allowLocal = true;
    context.controls.revokeOnReserve = false;
    expect(await context.reopen().admit(envelope)).toEqual(admission);
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
  } finally {
    context.close();
  }
});

test('an archived target is rejected per message without blocking other recipients', async () => {
  const context = setup();
  try {
    const other = context.addRecipient();
    context.identity
      .archiveConversation({ conversationId: context.recipient.id })
      .unwrap();
    const archived = context.request('A');
    const admission = await context.adapter.admit(archived);
    expect(admission.state).toBe('rejected');
    expect(context.inspect(archived.receipt.id).rejection?.reason).toBe(
      'target_changed'
    );
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      0
    );
    const live = context.request('B', 'payload-B', other.id);
    const liveAdmission = await context.adapter.admit(live);
    expect(liveAdmission.state).toBe('admitted');
  } finally {
    context.close();
  }
});

test('an oversized local reply ends the operation visibly while a sibling reply uploads', async () => {
  const context = setup();
  try {
    const a = context.request('A');
    const b = context.request('B');
    const admittedA = await context.adapter.admit(a);
    const admittedB = await context.adapter.admit(b);
    await context.adapter.flush();
    for (const [id, body, key] of [
      [admittedA.localMessageId, 'x'.repeat(16_385), 'reply-A'],
      [admittedB.localMessageId, 'reply-B', 'reply-B'],
    ]) {
      context.inbox
        .reply({
          body: body ?? '',
          idempotencyKey: key ?? '',
          messageId: id ?? '',
          provenance: { kind: 'native_tool', reference: 'test-worker' },
          recipientActorId: context.recipient.id,
        })
        .unwrap();
    }
    context.controls.rejectFailures = 1;
    await context.adapter.flush();
    expect(context.inspect(a.receipt.id).rejection).toBeNull();
    await context.adapter.flush();
    await context.adapter.flush();
    expect(context.controls.rejectAttempts).toBe(2);
    expect(context.inspect(a.receipt.id)).toMatchObject({
      providerReceipt: { state: 'accepted' },
      rejection: { reason: 'reply_too_large' },
      reply: null,
    });
    expect(context.adapter.inspect(a.receipt.id)).toMatchObject({
      lastError: 'reply_too_large',
      providerState: 'accepted',
      replyUploaded: false,
    });
    expect(context.inspect(b.receipt.id).reply?.body).toBe('reply-B');
    expect(
      context.inbox.listInbox(context.senders.A.id).unwrap()[0]?.body
    ).toHaveLength(16_385);
  } finally {
    context.close();
  }
});

test('a reply that fits is uploaded even when an oversized one came first', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const admitted = await context.adapter.admit(envelope);
    await context.adapter.flush();
    for (const [key, body] of [
      ['long', 'x'.repeat(16_385)],
      ['short', 'y'.repeat(16_384)],
    ] as const) {
      context.inbox
        .reply({
          body,
          idempotencyKey: key,
          messageId: admitted.localMessageId ?? '',
          provenance: { kind: 'native_tool', reference: 'test-worker' },
          recipientActorId: context.recipient.id,
        })
        .unwrap();
    }
    await context.adapter.flush();
    expect(context.inspect(envelope.receipt.id)).toMatchObject({
      rejection: null,
      reply: { body: 'y'.repeat(16_384) },
    });
  } finally {
    context.close();
  }
});

test('the fixed Codex submit helper executes the fake binary exactly once after authorization', async () => {
  const context = setup(true);
  try {
    const envelope = context.request('A');
    await context.adapter.admit(envelope);
    await context.adapter.flush();
    expect(context.actualNativeCalls()).toBe(1);
    expect(context.controls.authorizationCalls).toBe(2);
    expect(context.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
    await context.reopen().flush();
    expect(context.actualNativeCalls()).toBe(1);
  } finally {
    context.close();
  }
});

test('revocation at the real native submit boundary invokes no binary', async () => {
  const context = setup(true);
  try {
    const envelope = context.request('A');
    await context.adapter.admit(envelope);
    context.controls.denyAuthorizationAt = 2;
    await context.adapter.flush();
    expect(context.actualNativeCalls()).toBe(0);
    expect(context.controls.authorizationCalls).toBe(2);
    expect(context.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
  } finally {
    context.close();
  }
});

test('known remote reservation rejection holds one operation while sibling work progresses', async () => {
  const context = setup();
  try {
    const a = context.request('A');
    context.controls.reserveDenied = true;
    const held = await context.adapter.admit(a);
    expect(held.state).toBe('held');
    expect(context.adapter.inspect(a.receipt.id)?.lastError).toBe(
      'host_request_rejected'
    );
    context.controls.reserveDenied = false;
    const b = context.request('B');
    await context.adapter.admit(b);
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(b.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
  } finally {
    context.close();
  }
});

test('unknown work holds later operations for its recipient while another recipient proceeds', async () => {
  const context = setup();
  try {
    const a = context.request('A');
    const b = context.request('B');
    const other = context.addRecipient();
    const c = context.request(
      'A',
      'independent',
      other.id,
      'operation-independent'
    );
    await context.adapter.admit(a);
    const admittedB = await context.adapter.admit(b);
    await context.adapter.admit(c);
    context.controls.nativeThrowRemaining = 1;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(2);
    expect(context.inspect(a.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
    expect(context.inspect(b.receipt.id).providerReceipt).toBeNull();
    expect(context.adapter.inspect(b.receipt.id)?.lastError).toBe(
      'conversation_held'
    );
    expect(context.inspect(c.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
    expect(await context.adapter.admit(b)).toEqual(admittedB);
    const late = context.request(
      'B',
      'later-held',
      context.recipient.id,
      'operation-later-held'
    );
    const held = await context.adapter.admit(late);
    expect(held.state).toBe('held');
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      2
    );
    await context.reopen().flush();
    expect(context.controls.nativeCalls).toBe(2);
  } finally {
    context.close();
  }
});

for (const resolution of [
  'reply',
  'read',
  'consumed',
  'not_consumed',
  'operator',
] as const) {
  test(`definitive ${resolution} evidence releases later work across restart without retrying unknown work`, async () => {
    const context = setup();
    try {
      const original = context.request('A');
      const admitted = await context.adapter.admit(original);
      context.controls.nativeThrowRemaining = 1;
      await context.adapter.flush();
      const messageId = admitted.localMessageId ?? '';
      const [attempt] = context.inbox.listAttempts(messageId).unwrap();
      if (!attempt) {
        throw new Error('missing_test_attempt');
      }
      const provenance = {
        kind: 'operator' as const,
        reference: 'verified-test-resolution',
      };
      if (resolution === 'reply') {
        context.inbox
          .reply({
            body: 'late exact reply',
            idempotencyKey: 'resolution-reply',
            messageId,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      } else if (resolution === 'read') {
        context.inbox
          .recordRead({
            messageId,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      } else if (resolution === 'operator') {
        context.inbox
          .allowOperatorRetry({ attemptId: attempt.id, provenance })
          .unwrap();
      } else {
        context.inbox
          .reconcile({ attemptId: attempt.id, provenance, result: resolution })
          .unwrap();
      }
      const resumed = context.reopen();
      const next = context.request('B');
      const nextAdmission = await resumed.admit(next);
      expect(nextAdmission.state).toBe('admitted');
      await resumed.flush();
      expect(context.controls.nativeCalls).toBe(2);
      expect(context.inspect(original.receipt.id).providerReceipt?.state).toBe(
        'unknown'
      );
      expect(context.inspect(next.receipt.id).providerReceipt?.state).toBe(
        'accepted'
      );
      await context.reopen().flush();
      expect(context.controls.nativeCalls).toBe(2);
      expect(context.inbox.listAttempts(messageId).unwrap()).toHaveLength(1);
    } finally {
      context.close();
    }
  });
}

test('unknown reconciliation and definitive sibling evidence do not clear a recipient barrier', async () => {
  const context = setup();
  try {
    const original = context.request('A');
    const first = await context.adapter.admit(original);
    context.controls.nativeThrowRemaining = 1;
    await context.adapter.flush();
    const other = context.addRecipient();
    const sibling = context.request(
      'B',
      'sibling',
      other.id,
      'sibling-operation'
    );
    const siblingAdmission = await context.adapter.admit(sibling);
    await context.adapter.flush();
    const [originalAttempt] = context.inbox
      .listAttempts(first.localMessageId ?? '')
      .unwrap();
    const [siblingAttempt] = context.inbox
      .listAttempts(siblingAdmission.localMessageId ?? '')
      .unwrap();
    if (!originalAttempt || !siblingAttempt) {
      throw new Error('missing_test_attempt');
    }
    const provenance = {
      kind: 'operator' as const,
      reference: 'verified-test-resolution',
    };
    context.inbox
      .reconcile({
        attemptId: originalAttempt.id,
        provenance,
        result: 'unknown',
      })
      .unwrap();
    context.inbox
      .reconcile({
        attemptId: siblingAttempt.id,
        provenance,
        result: 'consumed',
      })
      .unwrap();
    context.inbox
      .recordRead({
        messageId: siblingAdmission.localMessageId ?? '',
        provenance,
        recipientActorId: other.id,
      })
      .unwrap();
    const resumed = context.reopen();
    const next = context.request('B');
    const held = await resumed.admit(next);
    expect(held.state).toBe('held');
    await resumed.flush();
    expect(context.controls.nativeCalls).toBe(2);
    expect(context.inspect(original.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
  } finally {
    context.close();
  }
});

test('missing executable records no submission and releases later work without retrying the original', async () => {
  const context = setup(true);
  try {
    const executable = readFileSync(context.codexPath, 'utf-8');
    rmSync(context.codexPath);
    const original = context.request('A');
    const admitted = await context.adapter.admit(original);
    await context.adapter.flush();
    expect(context.actualNativeCalls()).toBe(0);
    expect(context.inspect(original.receipt.id).providerReceipt?.state).toBe(
      'rejected'
    );
    const [attempt] = context.inbox
      .listAttempts(admitted.localMessageId ?? '')
      .unwrap();
    expect(attempt?.status).toBe('reserved');
    writeFileSync(context.codexPath, executable, { mode: 0o700 });
    const resumed = context.reopen();
    const next = context.request('B');
    const nextAdmission = await resumed.admit(next);
    expect(nextAdmission.state).toBe('admitted');
    await resumed.flush();
    expect(context.actualNativeCalls()).toBe(1);
    expect(context.inspect(original.receipt.id).providerReceipt?.state).toBe(
      'rejected'
    );
    expect(context.inspect(next.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
    await context.reopen().flush();
    expect(context.actualNativeCalls()).toBe(1);
  } finally {
    context.close();
  }
});

test('transient reservation failure leaves no local admission and retries the same operation once', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    context.controls.reserveRetryable = true;
    await expect(context.adapter.admit(envelope)).rejects.toThrow(
      'host_request_retryable'
    );
    expect(context.adapter.inspect(envelope.receipt.id)).toBeNull();
    expect(
      context.database
        .query<{ count: number }, []>(
          'SELECT COUNT(*) AS count FROM hosted_local_correspondence'
        )
        .get()?.count
    ).toBe(0);
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      0
    );
    expect(context.inspect(envelope.receipt.id).reservedAt).toBeNull();
    expect(context.controls.nativeCalls).toBe(0);
    context.controls.reserveRetryable = false;
    const resumed = context.reopen();
    const admitted = await resumed.admit(envelope);
    expect(admitted.state).toBe('admitted');
    expect(await resumed.admit(envelope)).toEqual(admitted);
    await resumed.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inbox.listInbox(context.recipient.id).unwrap()).toHaveLength(
      1
    );
    expect(context.inspect(envelope.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
    await context.reopen().flush();
    expect(context.controls.nativeCalls).toBe(1);
  } finally {
    context.close();
  }
});
