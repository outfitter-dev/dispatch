import type { HostedSqlDatabase } from './sql.js';
import { createOriginBindings } from './correspondence-origin.js';
import type { CorrespondenceOrigin } from './correspondence-origin.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type {
  HostedCorrespondenceCaller,
  HostedCorrespondenceClaim,
  HostedCorrespondenceHost,
  HostedCorrespondenceEnvelope,
  HostedCorrespondenceReceipt,
  HostedCorrespondenceReply,
  HostedCorrespondenceRejectionReason,
  HostedCorrespondenceRequest,
  HostedCorrespondenceTarget,
  HostedProviderReceipt,
} from './correspondence-types.js';
import {
  hostedCorrespondenceReceiptSchema,
  hostedCorrespondenceRejectionReasonSchema,
  hostedCorrespondenceReplySchema,
  hostedCorrespondenceRequestSchema,
  hostedCorrespondenceTargetSchema,
  hostedProviderReceiptSchema,
} from './correspondence-types.js';

interface OperationRow {
  actor_id: string;
  id: string;
  digest: string;
  grant_id: string;
  receipt: string;
  tenant_id: string;
}
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (reason: string): never => {
  throw new Error(reason);
};
const parseReceipt = (row: OperationRow): HostedCorrespondenceReceipt =>
  hostedCorrespondenceReceiptSchema.parse(JSON.parse(row.receipt));

const terminal = (receipt: HostedCorrespondenceReceipt) =>
  receipt.reply !== null ||
  receipt.rejection !== null ||
  receipt.providerReceipt?.state === 'rejected';

/** Persistence is supplied by the host; callers must secure the database and authenticate every request. */
export const createHostedCorrespondence = (options: {
  database: HostedSqlDatabase;
  now?: () => number;
  resolveSender: (
    caller: HostedCorrespondenceCaller,
    capability: string
  ) => CorrespondenceOrigin | null;
  resolveTarget: (
    caller: HostedCorrespondenceCaller,
    targetId: string
  ) => HostedCorrespondenceTarget | null;
}) => {
  const { database } = options;
  const origins = createOriginBindings(database);
  const now = options.now ?? Date.now;
  database.run(`CREATE TABLE IF NOT EXISTS hosted_correspondence (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    operation_key TEXT NOT NULL,
    digest TEXT NOT NULL,
    receipt TEXT NOT NULL,
    UNIQUE (tenant_id, grant_id, actor_id, origin_id, operation_key)
  ) STRICT`);
  // One row per operation, kept for good. It outlives any one copy of the host ledger.
  database.run(`CREATE TABLE IF NOT EXISTS hosted_correspondence_claims (
    operation_id TEXT PRIMARY KEY,
    claimant TEXT NOT NULL,
    claimed_at TEXT NOT NULL
  ) STRICT`);
  const findClaim = database.query<{ claimant: string }, [string]>(
    'SELECT claimant FROM hosted_correspondence_claims WHERE operation_id = ?'
  );
  const find = database.query<OperationRow, [string]>(
    'SELECT * FROM hosted_correspondence WHERE id = ?'
  );
  const findKey = database.query<
    OperationRow,
    [string, string, string, string, string]
  >(
    'SELECT * FROM hosted_correspondence WHERE tenant_id = ? AND grant_id = ? AND actor_id = ? AND origin_id = ? AND operation_key = ?'
  );
  const pendingRows = database.query<
    OperationRow,
    [string, string, string, number, string, number]
  >(
    "SELECT * FROM hosted_correspondence WHERE tenant_id = ? AND json_extract(receipt, '$.target.hostId') = ? AND json_extract(receipt, '$.target.hostIncarnation') = ? AND json_extract(receipt, '$.providerReceipt') IS NULL AND json_extract(receipt, '$.rejection') IS NULL AND rowid > ? AND (json_extract(receipt, '$.reservedAt') IS NOT NULL OR json_extract(receipt, '$.expiresAt') > ?) ORDER BY rowid LIMIT ?"
  );
  const rowOrder = database.query<{ ordinal: number }, [string]>(
    'SELECT rowid AS ordinal FROM hosted_correspondence WHERE id = ?'
  );
  const localOwner = database.query<
    { id: string },
    [string, string, string, string]
  >(
    "SELECT id FROM hosted_correspondence WHERE tenant_id = ? AND json_extract(receipt, '$.target.hostId') = ? AND json_extract(receipt, '$.target.hostIncarnation') = ? AND json_extract(receipt, '$.providerReceipt.localMessageId') = ?"
  );
  const replyOwner = database.query<
    { id: string },
    [string, string, string, string]
  >(
    "SELECT id FROM hosted_correspondence WHERE tenant_id = ? AND json_extract(receipt, '$.target.hostId') = ? AND json_extract(receipt, '$.target.hostIncarnation') = ? AND json_extract(receipt, '$.reply.localReplyId') = ?"
  );
  const insert = database.query(
    'INSERT INTO hosted_correspondence (id,tenant_id,grant_id,actor_id,origin_id,operation_key,digest,receipt) VALUES (?,?,?,?,?,?,?,?)'
  );
  const update = database.query(
    'UPDATE hosted_correspondence SET receipt = ? WHERE id = ?'
  );
  const sender = (caller: HostedCorrespondenceCaller, capability: string) =>
    options.resolveSender(caller, capability) ?? fail('sender_unavailable');
  const owned = (
    caller: HostedCorrespondenceCaller,
    capability: string,
    id: string
  ) => {
    const origin = sender(caller, capability);
    const row = find.get(id);
    if (
      !row ||
      row.tenant_id !== caller.tenantId ||
      row.grant_id !== caller.grantId ||
      row.actor_id !== caller.actorId
    ) {
      return fail('operation_unavailable');
    }
    const receipt = parseReceipt(row);
    return receipt.originConversationId === origin.conversationId &&
      origins.matches(id, origin)
      ? receipt
      : fail('operation_unavailable');
  };
  const hostOwned = (host: HostedCorrespondenceHost, id: string) => {
    const row = find.get(id);
    if (!row || row.tenant_id !== host.tenantId) {
      return fail('operation_unavailable');
    }
    const receipt = parseReceipt(row);
    return receipt.target.hostId === host.hostId &&
      receipt.target.hostIncarnation === host.incarnation
      ? receipt
      : fail('operation_unavailable');
  };
  const save = (receipt: HostedCorrespondenceReceipt) => {
    update.run(JSON.stringify(receipt), receipt.id);
    return receipt;
  };
  const admit = database.transaction(
    (
      caller: HostedCorrespondenceCaller,
      capability: string,
      input: HostedCorrespondenceRequest
    ) => {
      const parsed = hostedCorrespondenceRequestSchema.parse(input);
      const request = {
        ...parsed,
        expiresAt: new Date(parsed.expiresAt).toISOString(),
      };
      const origin = sender(caller, capability);
      const prior = findKey.get(
        caller.tenantId,
        caller.grantId,
        caller.actorId,
        origin.conversationId,
        request.operationKey
      );
      if (prior) {
        if (!origins.matches(prior.id, origin)) {
          return fail('operation_unavailable');
        }
        return prior.digest === digest(request)
          ? parseReceipt(prior)
          : fail('operation_conflict');
      }
      const expires = Date.parse(request.expiresAt);
      if (expires <= now() || expires > now() + 86_400_000) {
        return fail('invalid_expiry');
      }
      const target = hostedCorrespondenceTargetSchema.parse(
        options.resolveTarget(caller, request.targetId) ??
          fail('target_unavailable')
      );
      if (target.id !== request.targetId) {
        return fail('target_unavailable');
      }
      const receipt: HostedCorrespondenceReceipt = {
        body: request.body,
        createdAt: new Date(now()).toISOString(),
        expiresAt: request.expiresAt,
        id: randomUUID(),
        originConversationId: origin.conversationId,
        providerReceipt: null,
        rejection: null,
        reply: null,
        reservedAt: null,
        target,
      };
      insert.run(
        receipt.id,
        caller.tenantId,
        caller.grantId,
        caller.actorId,
        origin.conversationId,
        request.operationKey,
        digest(request),
        JSON.stringify(receipt)
      );
      origins.freeze(receipt.id, origin);
      return receipt;
    }
  );
  const reserve = database.transaction(
    (
      host: HostedCorrespondenceHost,
      id: string,
      currentTarget: HostedCorrespondenceTarget
    ) => {
      const receipt = hostOwned(host, id);
      if (
        digest(receipt.target) !==
        digest(hostedCorrespondenceTargetSchema.parse(currentTarget))
      ) {
        return fail('target_changed');
      }
      if (receipt.rejection !== null) {
        return fail('operation_rejected');
      }
      if (receipt.reservedAt !== null) {
        return receipt;
      }
      if (Date.parse(receipt.expiresAt) <= now()) {
        return fail('operation_expired');
      }
      return save({ ...receipt, reservedAt: new Date(now()).toISOString() });
    }
  );
  /**
   * Restores the reservation of work that the host already started, after this
   * database lost it. The frozen target must match, but the operation may have
   * expired and its target may have moved on, because nothing new is submitted:
   * the claim is spent here, so no host process can win it any more.
   */
  const recoverReservation = database.transaction(
    (
      host: HostedCorrespondenceHost,
      id: string,
      frozenTarget: HostedCorrespondenceTarget
    ) => {
      const receipt = hostOwned(host, id);
      if (
        digest(receipt.target) !==
        digest(hostedCorrespondenceTargetSchema.parse(frozenTarget))
      ) {
        return fail('target_changed');
      }
      // A recorded provider result already fences every future claim, even
      // when the reply itself was rejected as too large.
      if (receipt.providerReceipt !== null) {
        return receipt;
      }
      if (receipt.rejection !== null) {
        return fail('operation_rejected');
      }
      const recoveredAt = new Date(now()).toISOString();
      database.run(
        "INSERT OR IGNORE INTO hosted_correspondence_claims VALUES (?,'',?)",
        [id, recoveredAt]
      );
      return receipt.reservedAt === null
        ? save({ ...receipt, reservedAt: recoveredAt })
        : receipt;
    }
  );
  const claimSubmission = database.transaction(
    (
      host: HostedCorrespondenceHost,
      id: string,
      claimant: string,
      probe = false
    ): HostedCorrespondenceClaim => {
      const { providerReceipt, reservedAt } = hostOwned(host, id);
      if (reservedAt === null) {
        return fail('operation_unreserved');
      }
      const earlier = findClaim.get(id);
      if (providerReceipt !== null || earlier) {
        // The same process asks again only after it lost the answer.
        const claimed =
          providerReceipt === null && earlier?.claimant === claimant;
        return { claimed, providerReceipt };
      }
      if (probe) {
        return { claimed: true, providerReceipt: null };
      }
      database.run('INSERT INTO hosted_correspondence_claims VALUES (?,?,?)', [
        id,
        claimant,
        new Date(now()).toISOString(),
      ]);
      return { claimed: true, providerReceipt: null };
    }
  );
  const recordReceipt = database.transaction(
    (
      host: HostedCorrespondenceHost,
      id: string,
      input: HostedProviderReceipt
    ) => {
      const receipt = hostOwned(host, id);
      const providerReceipt = hostedProviderReceiptSchema.parse(input);
      if (receipt.reservedAt === null) {
        return fail('operation_unreserved');
      }
      if (receipt.providerReceipt !== null) {
        return digest(receipt.providerReceipt) === digest(providerReceipt)
          ? receipt
          : fail('receipt_conflict');
      }
      const priorOwner = localOwner.get(
        host.tenantId,
        host.hostId,
        host.incarnation,
        providerReceipt.localMessageId
      );
      if (priorOwner && priorOwner.id !== id) {
        return fail('receipt_conflict');
      }
      return save({ ...receipt, providerReceipt });
    }
  );
  const recordReply = database.transaction(
    (
      host: HostedCorrespondenceHost,
      id: string,
      input: HostedCorrespondenceReply
    ) => {
      const receipt = hostOwned(host, id);
      const reply = hostedCorrespondenceReplySchema.parse(input);
      if (
        !receipt.providerReceipt ||
        receipt.providerReceipt.localMessageId !== reply.replyToLocalMessageId
      ) {
        return fail('reply_lineage_mismatch');
      }
      if (receipt.providerReceipt.state === 'rejected') {
        return fail('reply_lineage_mismatch');
      }
      if (receipt.rejection !== null) {
        return fail('operation_rejected');
      }
      if (receipt.reply !== null) {
        return digest(receipt.reply) === digest(reply)
          ? receipt
          : fail('reply_conflict');
      }
      const priorOwner = replyOwner.get(
        host.tenantId,
        host.hostId,
        host.incarnation,
        reply.localReplyId
      );
      if (priorOwner && priorOwner.id !== id) {
        return fail('reply_conflict');
      }
      return save({ ...receipt, reply });
    }
  );
  const reject = database.transaction(
    (
      host: HostedCorrespondenceHost,
      id: string,
      input: HostedCorrespondenceRejectionReason
    ) => {
      const receipt = hostOwned(host, id);
      const reason = hostedCorrespondenceRejectionReasonSchema.parse(input);
      if (receipt.rejection !== null) {
        return receipt.rejection.reason === reason
          ? receipt
          : fail('rejection_conflict');
      }
      if (reason === 'reply_too_large') {
        if (
          !receipt.providerReceipt ||
          receipt.providerReceipt.state === 'rejected'
        ) {
          return fail('reply_lineage_mismatch');
        }
        if (receipt.reply !== null) {
          return fail('reply_conflict');
        }
      } else if (receipt.reservedAt !== null) {
        return fail('operation_reserved');
      }
      return save({
        ...receipt,
        rejection: { reason, recordedAt: new Date(now()).toISOString() },
      });
    }
  );
  return {
    admit: admit.immediate,
    /** Granted to one host process per operation. A restored or copied host ledger cannot win it again. A probe answers without spending the claim. */
    claimSubmission: claimSubmission.immediate,
    inspect: owned,
    matchesOrigin: origins.matches,
    /** Reserved operations remain visible for local reconciliation after a lost ACK. */
    pending(
      host: HostedCorrespondenceHost,
      limit: number,
      after?: string
    ): HostedCorrespondenceEnvelope[] {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return fail('invalid_limit');
      }
      let ordinal = 0;
      if (after !== undefined) {
        hostOwned(host, after);
        ordinal = rowOrder.get(after)?.ordinal ?? fail('operation_unavailable');
      }
      return pendingRows
        .all(
          host.tenantId,
          host.hostId,
          host.incarnation,
          ordinal,
          new Date(now()).toISOString(),
          limit
        )
        .map((row) => ({
          actorId: row.actor_id,
          grantId: row.grant_id,
          receipt: parseReceipt(row),
          tenantId: row.tenant_id,
        }));
    },
    recordReceipt: recordReceipt.immediate,
    recordReply: recordReply.immediate,
    recoverReservation: recoverReservation.immediate,
    reject: reject.immediate,
    reserve: reserve.immediate,
    async wait(
      caller: HostedCorrespondenceCaller,
      capability: string,
      id: string,
      timeoutMs: number,
      signal?: AbortSignal
    ) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 10_000) {
        return fail('invalid_wait');
      }
      signal?.throwIfAborted();
      const deadline = Date.now() + timeoutMs;
      let receipt = owned(caller, capability, id);
      while (!terminal(receipt) && Date.now() < deadline) {
        signal?.throwIfAborted();
        await delay(Math.max(0, Math.min(25, deadline - Date.now())));
        signal?.throwIfAborted();
        receipt = owned(caller, capability, id);
      }
      return { receipt, timedOut: !terminal(receipt) };
    },
  };
};
