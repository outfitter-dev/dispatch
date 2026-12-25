/** One message the daemon may deliver, as read by the delivery scan. */
export interface PendingDeliveryRow {
  created_at: string;
  id: string;
  recipient_actor_id: string;
  recipient_native_conversation_id: string;
  sender_actor_id: string;
}

const HOSTED_OWNED_FILTER =
  "AND NOT EXISTS (SELECT 1 FROM hosted_local_correspondence h WHERE json_extract(h.admission, '$.localMessageId') = m.id)";

/**
 * Messages that asked for delivery and have no attempt yet, or only the
 * daemon's own reserved one. A reservation comes before the submission, so
 * nothing was sent for it and the same attempt can still go out.
 *
 * A message is a candidate only when it froze the generation of the
 * recipient's live managed binding. One addressed while the recipient had no
 * live binding froze none; no attempt can be reserved for it, so it stays in
 * the inbox for the recipient to read.
 */
const candidateSql = (
  options: Readonly<{
    excludeHostedOwned: boolean;
    from: string;
    position: string;
    tail: string;
  }>
): string => {
  const hostedOwned = options.excludeHostedOwned ? HOSTED_OWNED_FILTER : '';
  return `SELECT m.id, m.created_at, m.sender_actor_id, m.recipient_actor_id, m.recipient_native_conversation_id
         ${options.from}
           ON m.recipient_actor_id = rb.conversation_id
          AND m.recipient_binding_generation = rb.generation
         WHERE rb.ended_at IS NULL
           AND rb.authority = 'manage'
           AND m.host_id = ?
           AND ${options.position}
           AND m.activation = 'request_delivery'
           AND m.recipient_provider = 'codex'
           AND m.recipient_profile_key = 'default'
           ${hostedOwned}
           AND NOT EXISTS (
             SELECT 1 FROM conversations c
             WHERE c.id = m.recipient_actor_id AND c.archived_at IS NOT NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM inbox_delivery_attempts a
             WHERE a.message_id = m.id
               AND (
                 a.status IN ('submitting', 'accepted_pending', 'unknown')
                 OR (a.status = 'reserved') <> (
                   a.attempt_scope = 'codex-native-queue'
                   AND a.idempotency_key = 'daemon-auto:' || m.id
                 )
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM inbox_message_facts f
             WHERE f.message_id = m.id
               AND f.fact_type IN ('read', 'ack', 'reply')
           )
         ${options.tail}`;
};

/**
 * One page of candidates, oldest first, after the `(created_at, id)` cursor.
 *
 * `CROSS JOIN` fixes the join order: live bindings first, then each
 * recipient's messages from the cursor through the
 * `(recipient_actor_id, created_at, id)` index. The row-value comparison is
 * what lets SQLite seek there, so a page reads forward from the cursor for
 * each live recipient instead of rereading the queue from its start.
 *
 * Parameters: host id, cursor `created_at`, cursor `id`.
 */
export const pendingDeliveryPageSql = (
  options: Readonly<{ excludeHostedOwned: boolean; pageSize: number }>
): string =>
  candidateSql({
    excludeHostedOwned: options.excludeHostedOwned,
    from: `FROM runtime_bindings rb
         CROSS JOIN inbox_messages m`,
    position: '(m.created_at, m.id) > (?, ?)',
    tail: `ORDER BY m.created_at ASC, m.id ASC
         LIMIT ${options.pageSize}`,
  });

/**
 * One message, when it is still a candidate.
 *
 * Parameters: host id, message id.
 */
export const pendingDeliveryByIdSql = (
  options: Readonly<{ excludeHostedOwned: boolean }>
): string =>
  candidateSql({
    excludeHostedOwned: options.excludeHostedOwned,
    from: `FROM inbox_messages m
         JOIN runtime_bindings rb`,
    position: 'm.id = ?',
    tail: '',
  });
