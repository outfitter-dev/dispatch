import { Buffer } from 'node:buffer';
import type { HostedCorrespondenceCaller } from './correspondence-types.js';
import { MailboxRefusalError } from './correspondence-retention.js';
import type { HostedSqlDatabase } from './sql.js';

// Conservative test-workspace budgets. Leave room for independent senders.
// Count retained results separately so a fast producer cannot evade limits
// simply by settling its work. Never charge a retry or result upload again.
const grant = { bytes: 262_144, pending: 32, retained: 256, waits: 4 };
const workspace = { bytes: 1_048_576, pending: 128, retained: 1024, waits: 16 };

interface Usage {
  grant_id: string;
  bytes: number;
  pending: number;
  retained: number;
}
const release = (map: Map<string, number>, key: string) => {
  const total = map.get(key) ?? 0;
  if (total <= 1) {
    map.delete(key);
  } else {
    map.set(key, total - 1);
  }
};

export const createMailboxBudgets = (database: HostedSqlDatabase) => {
  database.run(`CREATE INDEX IF NOT EXISTS hosted_retained_grants
    ON hosted_correspondence(tenant_id,grant_id)
    WHERE json_extract(receipt,'$.expired') IS NULL`);
  const usage = database.query<Usage, [string, string]>(`
    WITH retained AS (
      SELECT grant_id,CASE WHEN json_extract(receipt,'$.expiresAt') > ?
        AND json_extract(receipt,'$.providerReceipt') IS NULL
        AND json_extract(receipt,'$.rejection') IS NULL
      THEN length(CAST(receipt AS BLOB)) ELSE 0 END AS size
      FROM hosted_correspondence WHERE tenant_id=? AND json_extract(receipt,'$.expired') IS NULL
    )
    SELECT grant_id,count(*) AS retained,sum(size) AS bytes,sum(size>0) AS pending
    FROM retained GROUP BY grant_id`);
  const tenants = new Map<string, number>();
  const grants = new Map<string, number>();
  return {
    acquireWait(caller: HostedCorrespondenceCaller) {
      const { tenantId } = caller;
      const key = JSON.stringify([tenantId, caller.grantId]);
      const total = tenants.get(tenantId) ?? 0;
      const current = grants.get(key) ?? 0;
      if (total >= workspace.waits || current >= grant.waits) {
        throw new MailboxRefusalError('wait_limit');
      }
      tenants.set(tenantId, total + 1);
      grants.set(key, current + 1);
      return () => {
        release(tenants, tenantId);
        release(grants, key);
      };
    },
    requireCapacity(
      caller: HostedCorrespondenceCaller,
      createdAt: string,
      encoded: string
    ) {
      let pending = 1;
      let retained = 1;
      const size = Buffer.byteLength(encoded);
      let bytes = size;
      for (const row of usage.all(createdAt, caller.tenantId)) {
        if (
          row.grant_id === caller.grantId &&
          (row.pending >= grant.pending ||
            row.retained >= grant.retained ||
            row.bytes + size > grant.bytes)
        ) {
          throw new MailboxRefusalError('mailbox_full');
        }
        pending += row.pending;
        retained += row.retained;
        bytes += row.bytes;
      }
      if (
        pending > workspace.pending ||
        retained > workspace.retained ||
        bytes > workspace.bytes
      ) {
        throw new MailboxRefusalError('mailbox_full');
      }
    },
  };
};
