import type { HostedSqlDatabase } from './sql.js';

export interface HostEvent {
  operationId: string;
  sequence: number;
  state: 'admitted' | 'held' | 'rejected' | null;
}

/** Only a purged cursor resets the snapshot. A later hole marks this page
 * partial so a reader can still advance past a full preceding page. */
export const hostEvents = (
  database: HostedSqlDatabase,
  scope: string,
  cutoff: string,
  after?: string
) => {
  const cursor =
    after === undefined
      ? null
      : database
          .query<
            { sequence: number; expired: number },
            [string, string, string]
          >(
            "SELECT sequence,CASE WHEN envelope='' THEN 1 ELSE json_extract(envelope,'$.receipt.expiresAt')<=? END AS expired FROM hosted_host_deliveries WHERE scope=? AND operation_id=?"
          )
          .get(cutoff, scope, after);
  if (after !== undefined && !cursor) {
    throw new Error('operation_unavailable');
  }
  const expired = cursor?.expired === 1;
  const start = expired ? 0 : (cursor?.sequence ?? 0);
  const events = database
    .query<HostEvent, [string, number, string]>(
      `SELECT operation_id AS operationId,sequence,json_extract(outcome,'$.state') AS state
     FROM hosted_host_deliveries WHERE scope=? AND sequence>? AND CASE WHEN envelope='' THEN 0 ELSE json_extract(envelope,'$.receipt.expiresAt')>? END
     ORDER BY sequence LIMIT 100`
    )
    .all(scope, start, cutoff);
  const watermark =
    events.length === 100
      ? (events.at(-1)?.sequence ?? start)
      : (database
          .query<{ end: number }, [string]>(
            'SELECT coalesce(max(sequence),0) AS end FROM hosted_host_deliveries WHERE scope=?'
          )
          .get(scope)?.end ?? start);
  const status = watermark - start === events.length ? 'current' : 'partial';
  return { events, status: expired ? 'cursor_expired' : status, watermark };
};
