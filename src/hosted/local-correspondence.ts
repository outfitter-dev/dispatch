import { createHash, randomUUID } from 'node:crypto';

import type {
  HostedCorrespondenceClaim,
  HostedCorrespondenceEnvelope,
  HostedCorrespondenceRejectionReason,
  HostedProviderReceipt,
} from './correspondence-types.js';
import {
  hostedCorrespondenceEnvelopeSchema,
  hostedCorrespondenceReplySchema,
  hostedProviderReceiptSchema,
} from './correspondence-types.js';
import { resultCutoff } from './correspondence-retention.js';
import { hostScope } from './host-auth.js';
import { hostIntentDigest } from './host-queue.js';
import type { HostAdmission } from './host-queue.js';
import {
  createLocalCorrespondenceAuthority,
  LocalCorrespondencePolicyError,
} from './local-correspondence-authority.js';
import { createLocalCorrespondenceStore } from './local-correspondence-store.js';
import type { LocalCorrespondenceRow } from './local-correspondence-store.js';
import type { LocalCorrespondenceOptions } from './local-correspondence-types.js';

export type {
  LocalCorrespondenceOptions,
  LocalCorrespondenceGateway,
} from './local-correspondence-types.js';

/** Trying this operation again cannot help, so later work need not wait for it. */
class FinalRefusalError extends Error {
  override name = 'FinalRefusalError';
}

/** Local inbox admission commits before native work. The native adapter retains its own attempt ledger. */
export const createLocalCorrespondenceHost = (
  options: LocalCorrespondenceOptions
) => {
  const database = options.identity.databaseConnection();
  const now = options.now ?? Date.now;
  const scope = hostScope(options.host);
  const store = createLocalCorrespondenceStore(database, scope);
  const authority = createLocalCorrespondenceAuthority(options);
  const assertIngress = () => {
    if (!options.ingressEnabled()) {
      throw new Error('host_unavailable');
    }
  };
  const key = (id: string) =>
    createHash('sha256')
      .update(JSON.stringify([scope, id]))
      .digest('hex');
  const reference = (id: string) => `host-admission:${key(id)}`;
  const operationKey = (id: string) => `hosted-delivery:${key(id)}`;
  const prior = (envelope: HostedCorrespondenceEnvelope) => {
    const row = store.find(envelope.receipt.id);
    if (row && row.digest !== hostIntentDigest(envelope)) {
      throw new Error('operation_conflict');
    }
    return row;
  };
  const cachedEnvelope = (row: LocalCorrespondenceRow) => {
    try {
      const envelope = hostedCorrespondenceEnvelopeSchema.parse(
        JSON.parse(row.envelope)
      );
      return envelope.receipt.id === row.operation_id &&
        hostIntentDigest(envelope) === row.digest
        ? envelope
        : null;
    } catch {
      return null;
    }
  };
  const savedAdmission = (row: LocalCorrespondenceRow) =>
    JSON.parse(row.admission) as HostAdmission;
  const saveOutcome = database.transaction(
    (
      envelope: HostedCorrespondenceEnvelope,
      state: 'held' | 'rejected',
      reason: HostedCorrespondenceRejectionReason | null
    ) => {
      const existing = prior(envelope);
      if (existing) {
        return savedAdmission(existing);
      }
      const admission: HostAdmission = {
        localMessageId: null,
        reference: reference(envelope.receipt.id),
        state,
      };
      // Rejection and reservation can complete after the operator disables ingress.
      assertIngress();
      store.insert(envelope, admission, null, null, reason);
      return admission;
    }
  );
  const admitLocal = database.transaction(
    (envelope: HostedCorrespondenceEnvelope) => {
      const existing = prior(envelope);
      if (existing) {
        return savedAdmission(existing);
      }
      const verified = authority(envelope);
      if (store.hasEarlierUncertain(verified.binding.conversationId)) {
        const held: HostAdmission = {
          localMessageId: null,
          reference: reference(envelope.receipt.id),
          state: 'held',
        };
        store.insert(
          envelope,
          held,
          verified.senderId,
          verified.binding.conversationId,
          null
        );
        store.noteError(envelope.receipt.id, 'conversation_held');
        return held;
      }
      const message = options.inbox
        .sendInCurrentTransaction({
          activation: 'request_delivery',
          body: envelope.receipt.body,
          expectedRecipientBindingGeneration:
            envelope.receipt.target.bindingGeneration,
          hostId: options.host.hostId,
          idempotencyKey: `hosted:${key(envelope.receipt.id)}`,
          recipientProvider: verified.binding.provider,
          recipientReference: verified.binding.conversationId,
          senderActorId: verified.senderId,
        })
        .unwrap();
      const attempt = options.inbox
        .reserveAttempt({
          idempotencyKey: operationKey(envelope.receipt.id),
          messageId: message.id,
          scope: verified.attemptScope,
        })
        .unwrap();
      const admission: HostAdmission = {
        localMessageId: message.id,
        reference: reference(envelope.receipt.id),
        state: 'admitted',
      };
      store.insert(
        envelope,
        admission,
        verified.senderId,
        verified.binding.conversationId,
        null,
        {
          id: attempt.id,
          key: attempt.idempotencyKey,
          scope: attempt.attemptScope,
        }
      );
      return admission;
    }
  );
  const assertCurrent = async (
    envelope: HostedCorrespondenceEnvelope,
    row: LocalCorrespondenceRow
  ) => {
    assertIngress();
    await options.gateway.authorize(envelope.receipt.id);
    const verified = authority(envelope);
    if (
      verified.senderId !== row.sender_id ||
      verified.binding.conversationId !== row.recipient_id
    ) {
      throw new LocalCorrespondencePolicyError('authority_denied');
    }
  };
  const frozenAttempt = (row: LocalCorrespondenceRow) => {
    const admission = savedAdmission(row);
    if (!admission.localMessageId) {
      throw new Error('local_message_unavailable');
    }
    if (!row.attempt_id || !row.attempt_key || !row.attempt_scope) {
      throw new Error('local_attempt_unavailable');
    }
    const attempt = options.inbox.getAttempt(row.attempt_id).unwrap();
    if (
      attempt.messageId !== admission.localMessageId ||
      attempt.idempotencyKey !== row.attempt_key ||
      attempt.attemptScope !== row.attempt_scope
    ) {
      throw new Error('local_attempt_conflict');
    }
    return attempt;
  };
  const recoveredReceipt = (
    row: LocalCorrespondenceRow
  ): HostedProviderReceipt => {
    const attempt = frozenAttempt(row);
    let state: HostedProviderReceipt['state'] = 'unknown';
    if (attempt.status === 'accepted_pending') {
      state = 'accepted';
    }
    // A reserved attempt has never entered the native submission claim. Finalize
    // hosted work as no submission; never convert preclaim failure to ambiguity
    // or retry it after a later reconnect. The frozen reservation stays owned.
    if (attempt.status === 'rejected' || attempt.status === 'reserved') {
      state = 'rejected';
    }
    return {
      localMessageId: attempt.messageId,
      receiptReference: attempt.id,
      state,
    };
  };
  const submit = async (
    envelope: HostedCorrespondenceEnvelope,
    row: LocalCorrespondenceRow
  ) => {
    const admission = savedAdmission(row);
    if (!admission.localMessageId || !row.attempt_key || !row.attempt_scope) {
      throw new Error('local_attempt_unavailable');
    }
    if (!store.start(row.operation_id)) {
      return;
    }
    try {
      await assertCurrent(envelope, row);
      const receipt = hostedProviderReceiptSchema.parse(
        await options.submit({
          assertCurrent: async () => {
            try {
              await assertCurrent(envelope, row);
            } catch (error) {
              // Only this preflight proves that the adapter has not invoked
              // the provider. Its outer catch must not turn this into unknown.
              const attempt = frozenAttempt(row);
              if (attempt.status === 'submitting') {
                options.inbox
                  .recordRejected({
                    attemptId: attempt.id,
                    provenance: {
                      kind: 'native_tool',
                      reference: 'hosted:preflight-refused',
                    },
                  })
                  .unwrap();
              }
              throw error;
            }
          },
          attemptScope: row.attempt_scope,
          idempotencyKey: row.attempt_key,
          localMessageId: admission.localMessageId,
        })
      );
      if (receipt.localMessageId !== admission.localMessageId) {
        throw new Error('receipt_lineage_mismatch');
      }
    } catch {
      store.noteError(row.operation_id, 'provider_reconciliation_pending');
    }
    store.receipt(row.operation_id, JSON.stringify(recoveredReceipt(row)));
  };
  // Names this process at the gateway, so it can repeat a claim whose answer was
  // lost. Never store it: a copy of the ledger must not be able to claim as us.
  const claimant = randomUUID();
  /** Null when the gateway refuses the operation for good. */
  const askClaim = async (row: LocalCorrespondenceRow, probe: boolean) => {
    try {
      return await options.gateway.claimSubmission(
        row.operation_id,
        claimant,
        probe
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'host_request_rejected') {
        return null;
      }
      throw error;
    }
  };
  // The gateway granted this submission before this ledger remembers asking, so
  // the ledger was restored or copied, or stopped just after its claim. Take the
  // recorded result if there is one. Otherwise hold the outcome as unknown.
  const adoptEarlierSubmission = database.transaction(
    (
      row: LocalCorrespondenceRow,
      recorded: HostedCorrespondenceClaim['providerReceipt']
    ) => {
      if (!row.attempt_id) {
        throw new Error('local_attempt_unavailable');
      }
      const { localMessageId } = savedAdmission(row);
      if (recorded && recorded.localMessageId !== localMessageId) {
        throw new FinalRefusalError('receipt_lineage_mismatch');
      }
      // A rejected receipt says that nothing was submitted.
      if (
        recorded?.state !== 'rejected' &&
        options.inbox.getAttempt(row.attempt_id).unwrap().status === 'reserved'
      ) {
        options.inbox.recordEarlierSubmission(row.attempt_id).unwrap();
      }
      store.receipt(
        row.operation_id,
        JSON.stringify(recorded ?? recoveredReceipt(row))
      );
      if (recorded) {
        store.receiptUploaded(row.operation_id);
      }
    }
  );
  /** Submits admitted work, unless the gateway knows that it was submitted before. */
  const submitOnce = async (
    envelope: HostedCorrespondenceEnvelope | null,
    row: LocalCorrespondenceRow
  ) => {
    // Even an unreadable backup may have a spent claim. Probe without
    // consuming a fresh claim or trusting the damaged payload.
    const blocked = store.blocked(row.operation_id);
    const claim = await askClaim(row, blocked || !envelope);
    if (!claim) {
      throw new FinalRefusalError('claim_refused');
    }
    if (claim.expiration === 'unclaimed') {
      store.hold(row.operation_id);
      store.retirePayload(row.operation_id);
    } else if (!claim.claimed) {
      adoptEarlierSubmission.immediate(row, claim.providerReceipt);
    } else if (!envelope) {
      throw new FinalRefusalError('envelope_unreadable');
    } else if (blocked) {
      store.hold(row.operation_id);
    } else {
      await submit(envelope, row);
    }
  };
  /** Settles work whose process ended after it started. */
  const settleInterrupted = async (row: LocalCorrespondenceRow) => {
    // This ledger may be a copy from before the result reached the gateway.
    const claim = await askClaim(row, true);
    if (!claim) {
      // Refusing this probe cannot establish a prior invocation's outcome.
      throw new Error('recovery_pending');
    }
    if (
      claim.providerReceipt ||
      (!claim.claimed && claim.expiration !== 'unclaimed')
    ) {
      // A backup can predate the native invocation even though the gateway
      // spent the claim. A lost or expired result cannot prove rejection.
      adoptEarlierSubmission.immediate(row, claim.providerReceipt);
    } else {
      store.receipt(row.operation_id, JSON.stringify(recoveredReceipt(row)));
    }
  };
  const uploadRejection = async (
    id: string,
    reason: HostedCorrespondenceRejectionReason
  ) => {
    await options.gateway.reject(id, reason);
    store.rejectionUploaded(id);
    store.noteError(id, reason === 'reply_too_large' ? reason : null);
  };
  const localReplies = (
    senderId: string,
    recipientId: string | null,
    localMessageId: string
  ) =>
    options.inbox
      .listInbox(senderId)
      .unwrap()
      .filter(
        (message) =>
          message.replyTo === localMessageId &&
          message.senderActorId === recipientId &&
          message.recipientActorId === senderId &&
          message.hostId === options.host.hostId
      )
      .map((found) =>
        hostedCorrespondenceReplySchema.safeParse({
          body: found.body,
          localReplyId: found.id,
          replyToLocalMessageId: found.replyTo,
        })
      );
  const retired = async (
    row: LocalCorrespondenceRow,
    beforeUpload = false,
    incoming?: HostedCorrespondenceEnvelope
  ) => {
    if (row.payload_retired === 1) {
      return true;
    }
    // A matching incoming envelope can supply a missing deadline. Without
    // one, ask the gateway. Never infer expiry from a damaged host cache.
    if (!beforeUpload) {
      const receipt = (incoming ?? cachedEnvelope(row))?.receipt;
      if (receipt && receipt.expiresAt > resultCutoff(now())) {
        return false;
      }
    }
    const status = await askClaim(row, true);
    if (!status && beforeUpload) {
      throw new FinalRefusalError('claim_refused');
    }
    if (!status?.expiration) {
      return false;
    }
    store.retirePayload(row.operation_id);
    return true;
  };
  const upload = async (row: LocalCorrespondenceRow) => {
    if (await retired(row)) {
      return;
    }
    const receipt = row.receipt
      ? hostedProviderReceiptSchema.parse(JSON.parse(row.receipt))
      : null;
    // A rejection for an oversized reply is only valid after its receipt.
    if (receipt && row.receipt_uploaded === 0) {
      if (await retired(row, true)) {
        return;
      }
      await options.gateway.recordReceipt(row.operation_id, receipt);
      store.receiptUploaded(row.operation_id);
      if (await retired(row)) {
        return;
      }
      store.noteError(row.operation_id, null);
    }
    if (row.rejection && row.rejection_uploaded === 0) {
      await uploadRejection(
        row.operation_id,
        row.rejection as HostedCorrespondenceRejectionReason
      );
    }
    if (!receipt || row.rejection) {
      return;
    }
    if (
      receipt.state === 'rejected' ||
      row.reply_uploaded === 1 ||
      !row.sender_id
    ) {
      return;
    }
    let { reply } = row;
    if (reply === null) {
      const replies = localReplies(
        row.sender_id,
        row.recipient_id,
        receipt.localMessageId
      );
      if (replies.length === 0) {
        return;
      }
      const fitting = replies.find(({ success }) => success);
      if (!fitting?.success) {
        // Persist the outcome first so a lost response replays the same result.
        store.rejection(row.operation_id, 'reply_too_large');
        await uploadRejection(row.operation_id, 'reply_too_large');
        return;
      }
      reply = JSON.stringify(fitting.data);
      store.reply(row.operation_id, reply);
    }
    if (await retired(row, true)) {
      return;
    }
    await options.gateway.recordReply(
      row.operation_id,
      hostedCorrespondenceReplySchema.parse(JSON.parse(reply))
    );
    store.replyUploaded(row.operation_id);
  };
  /** Normally a lost ACK. After the gateway is restored, it also lacks the results. */
  const redeliver = async (
    envelope: HostedCorrespondenceEnvelope,
    row: LocalCorrespondenceRow
  ) => {
    const admission = savedAdmission(row);
    if (await retired(row, false, envelope)) {
      return admission;
    }
    if (admission.state === 'admitted' && !envelope.receipt.reservedAt) {
      const { id, target } = envelope.receipt;
      const started = row.state === 'submitting' || row.receipt !== null;
      try {
        await (started
          ? options.gateway.recoverReservation(id, target)
          : options.gateway.reserve(id, target));
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== 'host_request_rejected'
        ) {
          throw error;
        }
        store.noteError(id, 'host_request_rejected');
      }
    }
    store.resetUploads(envelope.receipt.id);
    return admission;
  };
  let flushing: Promise<void> | null = null;
  let cursor = 0;
  // Per recipient, the first work that could not settle in its last try. Later
  // work for that recipient must not overtake it.
  const waiting = new Map<string | null, number>();
  const flush = async () => {
    let rows = store.list(cursor);
    if (rows.length === 0) {
      cursor = 0;
      rows = store.list(cursor);
    }
    for (const row of rows) {
      assertIngress();
      cursor = row.ordinal;
      if (waiting.get(row.recipient_id) === row.ordinal) {
        waiting.delete(row.recipient_id);
      }
      try {
        if (row.state === 'admitted' && !waiting.has(row.recipient_id)) {
          await submitOnce(cachedEnvelope(row), row);
        } else if (row.state === 'submitting' && row.receipt === null) {
          await settleInterrupted(row);
        }
        assertIngress();
        const current = store.find(row.operation_id);
        if (current) {
          await upload(current);
        }
      } catch (error) {
        if (
          !(error instanceof FinalRefusalError) &&
          !waiting.has(row.recipient_id)
        ) {
          // Hold first, so that a failed read cannot let later work through.
          waiting.set(row.recipient_id, row.ordinal);
          if (!store.isOpen(row.operation_id)) {
            waiting.delete(row.recipient_id);
          }
        }
        store.noteError(row.operation_id, 'recovery_pending');
      }
    }
  };
  return {
    async admit(input: HostedCorrespondenceEnvelope): Promise<HostAdmission> {
      assertIngress();
      const envelope = hostedCorrespondenceEnvelopeSchema.parse(input);
      const existing = prior(envelope);
      if (existing) {
        return await redeliver(envelope, existing);
      }
      try {
        authority(envelope);
      } catch (error) {
        if (!(error instanceof LocalCorrespondencePolicyError)) {
          throw error;
        }
        let state: 'held' | 'rejected' = 'rejected';
        try {
          await options.gateway.reject(envelope.receipt.id, error.reason);
        } catch {
          state = 'held';
        }
        const outcome = saveOutcome.immediate(envelope, state, error.reason);
        if (state === 'rejected') {
          store.rejectionUploaded(envelope.receipt.id);
        }
        return outcome;
      }
      try {
        await options.gateway.reserve(
          envelope.receipt.id,
          envelope.receipt.target
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== 'host_request_rejected'
        ) {
          throw error;
        }
        const held = saveOutcome.immediate(envelope, 'held', null);
        store.noteError(envelope.receipt.id, 'host_request_rejected');
        return held;
      }
      try {
        return admitLocal.immediate(envelope);
      } catch (error) {
        if (!(error instanceof LocalCorrespondencePolicyError)) {
          throw error;
        }
        const held = saveOutcome.immediate(envelope, 'held', null);
        store.noteError(envelope.receipt.id, error.reason);
        return held;
      }
    },
    async flush() {
      assertIngress();
      if (flushing) {
        await flushing;
        return;
      }
      const running = flush();
      flushing = running;
      try {
        await running;
      } finally {
        if (flushing === running) {
          flushing = null;
        }
      }
    },
    inspect(id: string) {
      const row = store.find(id);
      return row
        ? {
            admission: savedAdmission(row),
            lastError: row.last_error,
            providerState: row.receipt
              ? hostedProviderReceiptSchema.parse(JSON.parse(row.receipt)).state
              : null,
            receiptUploaded: row.receipt_uploaded === 1,
            replyUploaded: row.reply_uploaded === 1,
            state: row.state,
          }
        : null;
    },
    /** Settle prior work after revocation without receiving or admitting a new payload. */
    async reconcile(id: string, digest: string) {
      assertIngress();
      const row = store.find(id);
      if (!row) {
        return null;
      }
      if (row.digest !== digest) {
        throw new Error('operation_conflict');
      }
      const admission = savedAdmission(row);
      if (await retired(row)) {
        return admission;
      }
      if (
        admission.state === 'admitted' &&
        (row.state === 'submitting' || row.receipt !== null)
      ) {
        const envelope = cachedEnvelope(row);
        if (envelope) {
          await options.gateway.recoverReservation(id, envelope.receipt.target);
        } else {
          // The digest identifies this admission, but cannot reconstruct a
          // target. Acknowledge the slot and try only the existing evidence.
          store.noteError(id, 'recovery_pending');
        }
      }
      store.resetUploads(id);
      return admission;
    },
  };
};
