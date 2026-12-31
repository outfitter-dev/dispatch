import { hostScope } from './host-auth.js';
import type { HostedSqlDatabase } from './sql.js';

// Synthetic staging only. Request expiry stops execution immediately. A host
// may still report an existing result for one additional day.
export const resultCutoff = (now: number) =>
  new Date(now - 86_400_000).toISOString();

type MailboxRefusal = 'result_expired' | 'mailbox_full' | 'wait_limit';
export class MailboxRefusalError extends Error {
  readonly code: MailboxRefusal;
  constructor(code: MailboxRefusal) {
    super(code);
    this.name = 'MailboxRefusalError';
    this.code = code;
  }
}

interface Candidate {
  id: string;
  tenant_id: string;
  host_id: string;
  incarnation: string;
}

/** Both copies live in the same gateway transaction. Keep the dedupe and
 * lineage keys even after the private result and admission event expire. */
export const createResultPurge = (
  database: HostedSqlDatabase,
  now: () => number
) => {
  database.run(`CREATE INDEX IF NOT EXISTS hosted_retained_expiry
    ON hosted_correspondence(json_extract(receipt, '$.expiresAt'))
    WHERE json_extract(receipt, '$.expired') IS NULL`);
  const due = database.query<Candidate, [string]>(`SELECT id,tenant_id,
    json_extract(receipt,'$.target.hostId') AS host_id,
    json_extract(receipt,'$.target.hostIncarnation') AS incarnation
    FROM hosted_correspondence WHERE json_extract(receipt,'$.expired') IS NULL
    AND json_extract(receipt,'$.expiresAt') <= ?
    ORDER BY json_extract(receipt,'$.expiresAt') LIMIT 100`);
  const scrub =
    database.query(`UPDATE hosted_correspondence SET receipt=json_object(
    'expired',1,
    'target',json_object('hostId',json_extract(receipt,'$.target.hostId'),
       'hostIncarnation',json_extract(receipt,'$.target.hostIncarnation')),
    'providerReceipt',json_object('localMessageId',json_extract(receipt,'$.providerReceipt.localMessageId')),
    'reply',json_object('localReplyId',json_extract(receipt,'$.reply.localReplyId')))
    WHERE id=?`);
  const scrubDelivery =
    database.query(`UPDATE hosted_host_deliveries SET envelope='',outcome=NULL
    WHERE scope=? AND operation_id=?`);
  return database.transaction(() => {
    const rows = due.all(resultCutoff(now()));
    for (const row of rows) {
      const scope = hostScope({
        hostId: row.host_id,
        incarnation: row.incarnation,
        tenantId: row.tenant_id,
      });
      scrub.run(row.id);
      scrubDelivery.run(scope, row.id);
    }
    return rows.length;
  }).immediate;
};
