import type { Database } from 'bun:sqlite';

import type { HostedCorrespondenceEnvelope } from './correspondence-types.js';
import { hostIntentDigest } from './host-queue.js';
import type { HostAdmission } from './host-queue.js';

export interface LocalCorrespondenceRow {
  admission: string;
  attempt_id: string | null;
  attempt_key: string | null;
  attempt_scope: string | null;
  digest: string;
  envelope: string;
  last_error: string | null;
  operation_id: string;
  ordinal: number;
  payload_retired: number;
  receipt: string | null;
  receipt_uploaded: number;
  recipient_id: string | null;
  rejection: string | null;
  rejection_uploaded: number;
  reply: string | null;
  reply_uploaded: number;
  sender_id: string | null;
  state: string;
}
export const createLocalCorrespondenceStore = (
  database: Database,
  scope: string
) => {
  database.run(`CREATE TABLE IF NOT EXISTS hosted_local_correspondence (
    scope TEXT NOT NULL, operation_id TEXT NOT NULL, digest TEXT NOT NULL, envelope TEXT NOT NULL,
    admission TEXT NOT NULL, last_error TEXT, attempt_id TEXT, attempt_key TEXT, attempt_scope TEXT, sender_id TEXT, recipient_id TEXT, state TEXT NOT NULL,
    rejection TEXT, rejection_uploaded INTEGER NOT NULL DEFAULT 0,
    receipt TEXT, receipt_uploaded INTEGER NOT NULL DEFAULT 0, reply TEXT, reply_uploaded INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(scope,operation_id)
  ) STRICT`);
  // Empty payloads alone can also come from damaged backups.
  const retired =
    "envelope='' AND last_error IS 'result_expired' AND state IN ('complete','held','rejected')";
  const find = database.query<LocalCorrespondenceRow, [string, string]>(
    `SELECT *,rowid AS ordinal, (${retired}) AS payload_retired FROM hosted_local_correspondence WHERE scope=? AND operation_id=?`
  );
  const uncertain = database.query<{ operation_id: string }, [string, number]>(
    // A replacement cannot read earlier operations. It must still respect
    // uncertain native delivery to the same local recipient.
    // Resolve the conversation barrier from exact local evidence, never by
    // rewriting the historical provider receipt or making its attempt retryable.
    `SELECT h.operation_id FROM hosted_local_correspondence h
     WHERE h.recipient_id=? AND h.rowid<?
       AND (h.state='submitting' OR json_extract(h.receipt,'$.state')='unknown')
       AND NOT EXISTS (
         SELECT 1 FROM inbox_message_facts fact
         JOIN inbox_messages message ON message.id=fact.message_id
         WHERE fact.message_id=json_extract(h.admission,'$.localMessageId')
           AND message.recipient_actor_id=h.recipient_id
           AND fact.actor_id=h.recipient_id
           AND fact.fact_type IN ('read','ack','reply')
       )
       AND NOT EXISTS (
         SELECT 1 FROM inbox_delivery_attempts attempt
         WHERE attempt.id=h.attempt_id
           AND attempt.message_id=json_extract(h.admission,'$.localMessageId')
           AND attempt.target_actor_id=h.recipient_id
           AND attempt.attempt_scope=h.attempt_scope
           AND attempt.idempotency_key=h.attempt_key
           AND (
             EXISTS (
               SELECT 1 FROM inbox_attempt_reconciliations reconciliation
               WHERE reconciliation.attempt_id=attempt.id
                 AND reconciliation.result IN ('consumed','not_consumed')
             ) OR EXISTS (
               SELECT 1 FROM inbox_retry_dispositions disposition
               WHERE disposition.attempt_id=attempt.id
             )
           )
       ) LIMIT 1`
  );
  const hasEarlierUncertain = (
    recipientId: string,
    before = Number.MAX_SAFE_INTEGER
  ) => uncertain.get(recipientId, before) !== null;
  /** Whether earlier uncertain work for the same recipient blocks this work. */
  const blocked = (id: string) => {
    const row = find.get(scope, id);
    return (
      row?.state === 'admitted' &&
      row.recipient_id !== null &&
      hasEarlierUncertain(row.recipient_id, row.ordinal)
    );
  };
  const hold = (id: string) => {
    database.run(
      "UPDATE hosted_local_correspondence SET state='held',last_error='conversation_held' WHERE scope=? AND operation_id=? AND state='admitted'",
      [scope, id]
    );
  };
  return {
    blocked,
    find: (id: string) => find.get(scope, id),
    hasEarlierUncertain,
    hold,
    insert(
      envelope: HostedCorrespondenceEnvelope,
      admission: HostAdmission,
      senderId: string | null,
      recipientId: string | null,
      rejection: string | null,
      attempt: { id: string; key: string; scope: string } | null = null
    ) {
      database.run(
        'INSERT INTO hosted_local_correspondence(scope,operation_id,digest,envelope,admission,attempt_id,attempt_key,attempt_scope,sender_id,recipient_id,state,rejection) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [
          scope,
          envelope.receipt.id,
          hostIntentDigest(envelope),
          JSON.stringify(envelope),
          JSON.stringify(admission),
          attempt?.id ?? null,
          attempt?.key ?? null,
          attempt?.scope ?? null,
          senderId,
          recipientId,
          admission.state,
          rejection,
        ]
      );
    },
    /** Work that a later flush still has to submit or settle. */
    isOpen(id: string) {
      const row = find.get(scope, id);
      return (
        row?.state === 'admitted' ||
        (row?.state === 'submitting' && row.receipt === null)
      );
    },
    list: (after: number) =>
      database
        .query<LocalCorrespondenceRow, [string, number]>(
          `SELECT *,rowid AS ordinal, 0 AS payload_retired FROM hosted_local_correspondence WHERE scope=? AND rowid>? AND NOT (${retired}) ORDER BY rowid LIMIT 100`
        )
        .all(scope, after),
    noteError(id: string, reason: string | null) {
      database.run(
        'UPDATE hosted_local_correspondence SET last_error=? WHERE scope=? AND operation_id=?',
        [reason, scope, id]
      );
    },
    receipt(id: string, value: string) {
      database.run(
        "UPDATE hosted_local_correspondence SET receipt=?,state='complete' WHERE scope=? AND operation_id=? AND receipt IS NULL",
        [value, scope, id]
      );
    },
    receiptUploaded(id: string) {
      database.run(
        'UPDATE hosted_local_correspondence SET receipt_uploaded=1 WHERE scope=? AND operation_id=?',
        [scope, id]
      );
    },
    rejection(id: string, reason: string) {
      database.run(
        'UPDATE hosted_local_correspondence SET rejection=? WHERE scope=? AND operation_id=? AND rejection IS NULL',
        [reason, scope, id]
      );
    },
    rejectionUploaded(id: string) {
      database.run(
        'UPDATE hosted_local_correspondence SET rejection_uploaded=1 WHERE scope=? AND operation_id=?',
        [scope, id]
      );
    },
    reply(id: string, value: string) {
      database.run(
        'UPDATE hosted_local_correspondence SET reply=? WHERE scope=? AND operation_id=?',
        [value, scope, id]
      );
    },
    replyUploaded(id: string) {
      database.run(
        'UPDATE hosted_local_correspondence SET reply_uploaded=1 WHERE scope=? AND operation_id=?',
        [scope, id]
      );
    },
    /** The gateway asked again, so its copy may predate results already sent. */
    resetUploads(id: string) {
      database.run(
        'UPDATE hosted_local_correspondence SET receipt_uploaded=0,rejection_uploaded=0,reply_uploaded=0 WHERE scope=? AND operation_id=?',
        [scope, id]
      );
    },
    // Preserve local admission, attempt and uncertainty evidence, including
    // whether the gateway ever acknowledged an upload. Never edit the inbox.
    retirePayload(id: string) {
      database.run(
        "UPDATE hosted_local_correspondence SET envelope='',reply=NULL,last_error='result_expired' WHERE scope=? AND operation_id=? AND state IN ('complete','held','rejected')",
        [scope, id]
      );
    },
    start(id: string) {
      return database
        .transaction(() => {
          if (find.get(scope, id)?.state !== 'admitted') {
            return false;
          }
          if (blocked(id)) {
            hold(id);
            return false;
          }
          database.run(
            "UPDATE hosted_local_correspondence SET state='submitting' WHERE scope=? AND operation_id=?",
            [scope, id]
          );
          return true;
        })
        .immediate();
    },
  };
};
