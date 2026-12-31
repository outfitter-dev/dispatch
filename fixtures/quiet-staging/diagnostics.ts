import { eligibleHosts, hostScope } from '../../src/hosted/host-auth.js';
import type {
  HostCredential,
  HostIdentity,
} from '../../src/hosted/host-auth.js';
import { publicationFresh } from '../../src/hosted/directory.js';
import type {
  DirectoryAuthority,
  DirectoryPublication,
} from '../../src/hosted/directory.js';
import type { createHostRelay } from '../../src/hosted/host-relay.js';
import type { StagingGrant } from './grants.js';

import type { HostedSqlDatabase } from '../../src/hosted/sql.js';
import { resultCutoff } from '../../src/hosted/correspondence-retention.js';

// Stay on the retained-grant index. Select only counts and one timestamp.
// A reservation can still need a result after its execution deadline.
const backlogFor = (database: HostedSqlDatabase, now: number) => {
  const summary = database.query<
    {
      oldest: string | null;
      queued: number;
      reserved: number;
      unknownReceipts: number;
    },
    [string, string, string, string, string]
  >(`WITH retained AS (
    SELECT json_extract(receipt,'$.createdAt') AS created,
      json_extract(receipt,'$.expiresAt') AS expires,
      json_extract(receipt,'$.reservedAt') AS reservation,
      json_extract(receipt,'$.rejection') IS NULL AS unrejected,
      json_extract(receipt,'$.providerReceipt.state') AS outcome
    FROM hosted_correspondence
    WHERE tenant_id=? AND json_extract(receipt,'$.expired') IS NULL
      AND json_extract(receipt,'$.target.hostId')=?
      AND json_extract(receipt,'$.target.hostIncarnation')=?
      AND json_extract(receipt,'$.expiresAt')>?
    ), active AS (
      SELECT created,reservation,outcome,unrejected,
        unrejected AND outcome IS NULL AND reservation IS NULL AND expires>? AS queued
      FROM retained
    )
    SELECT min(created) FILTER (WHERE queued) AS oldest,
      count(*) FILTER (WHERE queued) AS queued,
      count(*) FILTER (WHERE unrejected AND reservation IS NOT NULL AND outcome IS NULL) AS reserved,
      count(*) FILTER (WHERE outcome='unknown') AS unknownReceipts
    FROM active`);
  const cutoff = resultCutoff(now);
  const timestamp = new Date(now).toISOString();
  return (host: HostIdentity) => {
    const row = summary.get(
      host.tenantId,
      host.hostId,
      host.incarnation,
      cutoff,
      timestamp
    );
    if (!row) {
      throw new Error('diagnostics_unavailable');
    }
    const oldest = row.oldest ? Date.parse(row.oldest) : Number.NaN;
    return {
      oldestQueuedAgeMs: oldest <= now ? now - oldest : null,
      queued: row.queued,
      reserved: row.reserved,
      unknownReceipts: row.unknownReceipts,
    };
  };
};

/** Operator-only counts in configuration order. Never serialize raw identities,
 * socket tokens, grant selectors, published labels or message content. */
export const gatewayDiagnostics = (input: {
  authorities: readonly DirectoryAuthority[];
  credentials: readonly HostCredential[];
  database: HostedSqlDatabase;
  grants: readonly StagingGrant[];
  now: number;
  observe: ReturnType<typeof createHostRelay>['observe'];
  publication: (host: HostIdentity) => DirectoryPublication | null;
}) => {
  const { authorities, credentials, now } = input;
  const backlog = backlogFor(input.database, now);
  const active = input.grants.filter((grant) => grant.active);
  const current = new Set(eligibleHosts(authorities, credentials, now));
  const stations = authorities.slice(0, 100).map((host, slot) => {
    const scope = hostScope(host);
    const records = credentials.filter(
      (record) => hostScope(record.host) === scope
    );
    const available = current.has(host);
    const credential = () => {
      if (available) {
        return 'current';
      }
      if (!records.length) {
        return 'missing';
      }
      return records.some((record) => record.expiresAt > now)
        ? 'ambiguous'
        : 'expired';
    };
    const publication = input.publication(host);
    const directory = () => {
      if (!publication || hostScope(publication.snapshot) !== scope) {
        return 'missing';
      }
      return publicationFresh(publication, now, 300_000) ? 'fresh' : 'stale';
    };
    const grants = active.filter(
      (grant) =>
        grant.tenantId === host.tenantId &&
        host.grants.some(
          (entry) =>
            entry.actorId === grant.actorId && entry.grantId === grant.grantId
        )
    );
    const state = directory();
    const publicationAgeMs =
      publication &&
      state !== 'missing' &&
      publication.receivedAt <= now &&
      publication.snapshot.generatedAt <= now
        ? now -
          Math.min(publication.receivedAt, publication.snapshot.generatedAt)
        : null;
    return {
      activeGrants: grants.length,
      backlog: backlog(host),
      credential: credential(),
      directory: state,
      publicationAgeMs,
      publishedEntries:
        state === 'missing' ? 0 : publication?.snapshot.entries.length,
      slot,
      ...(available ? input.observe(host) : { lease: 'unavailable' }),
    };
  });
  return {
    activeGrants: active.length,
    observedAt: now,
    observer: 'gateway',
    partial: stations.length < authorities.length,
    stations,
  };
};
