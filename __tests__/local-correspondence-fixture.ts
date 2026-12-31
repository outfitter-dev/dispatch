import { Database } from 'bun:sqlite';
import {
  copyFileSync,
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
/** One host ledger on disk and one gateway in memory, each restorable from a copy. */
export const setup = (nativeBoundary = false) => {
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
  let offset = 0;
  const now = () => Date.now() + offset;
  const openRemote = (database: Database) =>
    createHostedCorrespondence({
      database,
      now,
      resolveSender: (caller, capability) =>
        capability === 'cap'
          ? {
              bindingGeneration: 1,
              conversationId: caller.sessionMarker,
              routeFingerprint: 'origin',
            }
          : null,
      resolveTarget: (_caller, id) => targets.get(id) ?? null,
    });
  let remoteDatabase = new Database(':memory:');
  let remote = openRemote(remoteDatabase);
  const callers = new Map<string, HostedCorrespondenceCaller>();
  const controls = {
    allowLocal: true,
    allowRemote: true,
    authorizationCalls: 0,
    claimAnswerLost: false,
    claimFailures: 0,
    claimUnavailable: false,
    denyAuthorizationAt: 0,
    duringAuthorization: null as (() => void) | null,
    duringNative: null as (() => void) | null,
    duringReject: null as (() => void) | null,
    hostClock: 0,
    ingressEnabled: () => true as boolean,
    nativeCalls: 0,
    nativeThrowRemaining: 0,
    nativeThrows: false,
    receiptFailures: 0,
    rejectAttempts: 0,
    rejectFailures: 0,
    replyAnswerLost: false,
    replyAttempts: 0,
    reserveDenied: false,
    reserveRetryable: false,
    revokeOnReserve: false,
    uploadAttempts: 0,
  };
  const gateway = {
    authorize(id: string) {
      controls.authorizationCalls += 1;
      controls.duringAuthorization?.();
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
    claimSubmission(id: string, claimant: string, probe: boolean) {
      if (controls.claimUnavailable) {
        return Promise.reject(new Error('host_request_retryable'));
      }
      if (controls.claimFailures > 0) {
        controls.claimFailures -= 1;
        return Promise.reject(new TypeError('Unable to connect'));
      }
      const claim = remote.claimSubmission(host, id, claimant, probe);
      if (controls.claimAnswerLost) {
        controls.claimAnswerLost = false;
        return Promise.reject(new Error('host_request_retryable'));
      }
      return Promise.resolve(claim);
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
    recordReply(id: string, reply: Parameters<typeof remote.recordReply>[2]) {
      controls.replyAttempts += 1;
      const receipt = remote.recordReply(host, id, reply);
      if (controls.replyAnswerLost) {
        controls.replyAnswerLost = false;
        return Promise.reject(new Error('host_request_retryable'));
      }
      return Promise.resolve(receipt);
    },
    recoverReservation: (id: string, frozen: typeof target) =>
      Promise.resolve().then(() => remote.recoverReservation(host, id, frozen)),
    reject(id: string, reason: Parameters<typeof remote.reject>[2]) {
      controls.rejectAttempts += 1;
      controls.duringReject?.();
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
      ingressEnabled: () => controls.ingressEnabled(),
      now: () => now() + controls.hostClock,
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
            controls.duringNative?.();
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
    /** Copies the host ledger now. The result puts that copy back and restarts the host. */
    backUpHost() {
      const copy = join(directory, `backup-${crypto.randomUUID()}.sqlite`);
      identity.databaseConnection().run('VACUUM INTO ?', [copy]);
      return () => {
        identity.close();
        for (const suffix of ['-wal', '-shm']) {
          rmSync(path + suffix, { force: true });
        }
        copyFileSync(copy, path);
        return this.reopen();
      };
    },
    /** Copies the gateway ledger now. The result puts that copy back. */
    backUpRemote() {
      const copy = remoteDatabase.serialize();
      return () => {
        remoteDatabase.close();
        remoteDatabase = Database.deserialize(copy);
        remote = openRemote(remoteDatabase);
      };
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
    expireResults() {
      offset += 86_460_000;
      return remote.purgeExpired();
    },
    gateway,
    host,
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
    /** What the gateway would still hand this host after a reconnect. */
    pending: () => remote.pending(host, 100),
    recipient,
    get remoteDatabase() {
      return remoteDatabase;
    },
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
      frozen: Partial<typeof target> = {},
      expiresAt = new Date(now() + 60_000).toISOString()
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
        expiresAt,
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
