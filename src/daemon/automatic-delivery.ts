import type { Database } from 'bun:sqlite';

import { isCodexQueueThreadId } from '../providers/codex-queue.js';
import type { AddressedMessage } from '../store/inbox/types.js';
import { migrateWorkerOwnership } from '../runtime/worker-ownership.js';
import { pendingDeliveryByIdSql } from './pending-delivery.js';
import type { PendingDeliveryRow } from './pending-delivery.js';

export const automaticDeliveryStates = [
  'not_requested',
  'expected',
  'sender_not_approved',
  'recipient_not_reachable',
  'already_handled',
] as const;

export type AutomaticDelivery = (typeof automaticDeliveryStates)[number];

/** Hosted work has its own grant check, so the daemon leaves it alone. */
export const hasHostedCorrespondence = (database: Database): boolean =>
  database
    .query(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosted_local_correspondence'"
    )
    .get() !== null;

/**
 * Whether the daemon may hand over a sender's messages without a person: the
 * server lists the sender, it is the local operator, or it is the recipient's
 * recorded parent.
 */
export const isApprovedAutoDeliverySender = (
  database: Database,
  approvedSenders: ReadonlySet<string>,
  senderActorId: string,
  recipientActorId: string
): boolean => {
  if (approvedSenders.has(senderActorId)) {
    return true;
  }
  const operatorKey = database
    .query<{ present: number }, [string]>(
      `SELECT 1 AS present FROM native_keys
       WHERE conversation_id = ? AND profile_key = 'dispatch-operator'
       LIMIT 1`
    )
    .get(senderActorId);
  if (operatorKey !== null) {
    return true;
  }
  const parentLink = database
    .query<{ present: number }, [string, string]>(
      `SELECT 1 AS present FROM managed_worker_ownership
       WHERE parent_conversation_id = ? AND child_conversation_id = ?
       LIMIT 1`
    )
    .get(senderActorId, recipientActorId);
  return parentLink !== null;
};

/**
 * Whether delivery was tried, or the recipient already dealt with it. The
 * daemon's own reservation comes before any submission, so it is no try.
 */
const wasHandled = (database: Database, messageId: string): boolean =>
  database
    .query<{ present: number }, [string, string]>(
      `SELECT 1 AS present FROM inbox_delivery_attempts
       WHERE message_id = ?
         AND NOT (
           status = 'reserved'
           AND attempt_scope = 'codex-native-queue'
           AND idempotency_key = 'daemon-auto:' || message_id
         )
       UNION ALL
       SELECT 1 FROM inbox_message_facts
       WHERE message_id = ? AND fact_type IN ('read', 'ack', 'reply')
       LIMIT 1`
    )
    .get(messageId, messageId) !== null;

/**
 * What a sender can expect of the daemon for one stored message. The daemon
 * applies the same rules, but it reads its own list of approved senders, so a
 * sender only that list names is reported here as not approved. Whether a
 * daemon runs for the message's host is not checked.
 */
export const automaticDeliveryOf = (
  database: Database,
  approvedSenders: ReadonlySet<string>,
  message: AddressedMessage
): AutomaticDelivery => {
  if (message.activation !== 'request_delivery') {
    return 'not_requested';
  }
  // The daemon's own query decides first, so the two cannot disagree. The
  // message is classified further only when the daemon would pass over it.
  const pending = database
    .query<PendingDeliveryRow, [string, string]>(
      pendingDeliveryByIdSql({
        excludeHostedOwned: hasHostedCorrespondence(database),
      })
    )
    .get(message.hostId, message.id);
  if (
    pending === null ||
    !isCodexQueueThreadId(pending.recipient_native_conversation_id)
  ) {
    return wasHandled(database, message.id)
      ? 'already_handled'
      : 'recipient_not_reachable';
  }
  migrateWorkerOwnership(database);
  return isApprovedAutoDeliverySender(
    database,
    approvedSenders,
    message.senderActorId,
    message.recipientActorId
  )
    ? 'expected'
    : 'sender_not_approved';
};
