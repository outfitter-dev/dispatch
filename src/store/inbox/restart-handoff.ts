import type { Database } from 'bun:sqlite';

const DAEMON_RESERVATION =
  "status = 'reserved' AND attempt_scope = 'codex-native-queue' AND idempotency_key = 'daemon-auto:' || message_id";

/**
 * Lets requests that wait for a restarted agent reach its new generation.
 *
 * A message freezes the generation of its recipient, and delivery refuses any
 * other. A restart keeps the native session, so a request that was never
 * submitted is still meant for it. Nothing moves that could have arrived: a
 * request that was submitted, whatever came of it, keeps its generation and its
 * hold, and so does one that the agent has read, answered or acknowledged. A
 * reservation by the daemon comes before any submission, so it moves along.
 *
 * Runs in the transaction that binds the new generation.
 */
export const handOffUnsentRequests = (
  database: Database,
  input: Readonly<{
    conversationId: string;
    fromGeneration: number;
    toGeneration: number;
  }>
): void => {
  const inbox = database
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_messages'"
    )
    .get();
  if (inbox === null) {
    return;
  }
  const moved = database
    .query<{ id: string }, [number, string, number]>(
      `UPDATE inbox_messages SET recipient_binding_generation = ?
       WHERE recipient_actor_id = ? AND recipient_binding_generation = ?
         AND activation = 'request_delivery'
         AND NOT EXISTS (
           SELECT 1 FROM inbox_message_facts AS f
           WHERE f.message_id = inbox_messages.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM inbox_delivery_attempts AS a
           WHERE a.message_id = inbox_messages.id
             AND a.status <> 'rejected'
             AND NOT (${DAEMON_RESERVATION})
         )
       RETURNING id`
    )
    .all(input.toGeneration, input.conversationId, input.fromGeneration);
  for (const { id } of moved) {
    database.run(
      `UPDATE inbox_delivery_attempts SET binding_generation = ?
       WHERE message_id = ? AND ${DAEMON_RESERVATION}`,
      [input.toGeneration, id]
    );
  }
};
