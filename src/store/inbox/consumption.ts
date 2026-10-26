import type { Database } from 'bun:sqlite';

export const messageHasRecipientConsumption = (
  database: Database,
  messageId: string
): boolean =>
  database
    .query<{ present: number }, [string]>(
      `SELECT 1 AS present
       FROM inbox_message_facts AS fact
       JOIN inbox_messages AS message ON message.id = fact.message_id
       WHERE fact.message_id = ?
         AND fact.actor_id = message.recipient_actor_id
         AND fact.fact_type IN ('read', 'ack', 'reply')
       LIMIT 1`
    )
    .get(messageId) !== null;
