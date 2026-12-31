import { z } from 'zod';

import { hostedIdentifierSchema as identifier } from './host-auth.js';
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const directoryScopeSchema = z.strictObject({
  actorId: identifier,
  grantId: identifier,
  tenantId: identifier,
});
export type DirectoryScope = z.infer<typeof directoryScopeSchema>;
export const directoryEntrySchema = directoryScopeSchema.extend({
  bindingGeneration: z.number().int().positive(),
  contractHash: fingerprint,
  id: identifier,
  label: z.string().trim().min(1).max(128),
  routeFingerprint: fingerprint,
  state: z.enum(['active', 'relink_required']),
});
export const directorySnapshotSchema = z.strictObject({
  entries: z.array(directoryEntrySchema).max(100),
  generatedAt: z.number().int().nonnegative(),
  hostId: identifier,
  incarnation: identifier,
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  tenantId: identifier,
});
export type DirectorySnapshot = z.infer<typeof directorySnapshotSchema>;
export interface DirectoryAuthority {
  hostId: string;
  incarnation: string;
  tenantId: string;
  grants: readonly { grantId: string; actorId: string }[];
  dedicatedSessions?: readonly {
    actorId: string;
    grantId: string;
    conversationId: string;
    operatorReference: string;
  }[];
}
export interface DirectoryPublication {
  receivedAt: number;
  snapshot: DirectorySnapshot;
}
const enrolled = (snapshot: DirectorySnapshot, authority: DirectoryAuthority) =>
  snapshot.hostId === authority.hostId &&
  snapshot.incarnation === authority.incarnation &&
  snapshot.tenantId === authority.tenantId;
const granted = (scope: DirectoryScope, authority: DirectoryAuthority) =>
  scope.tenantId === authority.tenantId &&
  authority.grants.some(
    (grant) =>
      grant.grantId === scope.grantId && grant.actorId === scope.actorId
  );
const key = (entry: DirectoryScope & { id: string }) =>
  JSON.stringify([entry.tenantId, entry.grantId, entry.actorId, entry.id]);

/** Call inside the authenticated station's durable storage transaction. Snapshots are complete. */
export const acceptDirectorySnapshot = (
  current: DirectoryPublication | null,
  input: unknown,
  authority: DirectoryAuthority,
  receivedAt: number
): DirectoryPublication => {
  const snapshot = directorySnapshotSchema.parse(input);
  if (!enrolled(snapshot, authority)) {
    throw new Error('directory_station_unavailable');
  }
  if (!snapshot.entries.every((entry) => granted(entry, authority))) {
    throw new Error('directory_grant_unavailable');
  }
  if (new Set(snapshot.entries.map(key)).size !== snapshot.entries.length) {
    throw new Error('directory_duplicate_target');
  }
  if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) {
    throw new Error('directory_invalid_clock');
  }
  snapshot.entries.sort((a, b) => key(a).localeCompare(key(b)));
  if (current && enrolled(current.snapshot, authority)) {
    if (snapshot.sequence < current.snapshot.sequence) {
      throw new Error('directory_snapshot_stale');
    }
    if (snapshot.sequence === current.snapshot.sequence) {
      if (JSON.stringify(snapshot) !== JSON.stringify(current.snapshot)) {
        throw new Error('directory_snapshot_conflict');
      }
      return current;
    }
  }
  return { receivedAt, snapshot };
};

const latestPublications = (publications: readonly DirectoryPublication[]) => {
  const latest = new Map<string, DirectoryPublication>();
  for (const publication of publications) {
    const station = JSON.stringify([
      publication.snapshot.hostId,
      publication.snapshot.tenantId,
      publication.snapshot.incarnation,
    ]);
    const prior = latest.get(station);
    if (!prior || publication.snapshot.sequence > prior.snapshot.sequence) {
      latest.set(station, publication);
    }
  }
  return [...latest.values()];
};

export const publicationFresh = (
  publication: DirectoryPublication,
  now: number,
  freshnessMs: number
) =>
  now >= publication.receivedAt &&
  now - publication.receivedAt < freshnessMs &&
  now >= publication.snapshot.generatedAt &&
  now - publication.snapshot.generatedAt < freshnessMs;

const scopedTargets = (
  publications: readonly DirectoryPublication[],
  authorities: readonly DirectoryAuthority[],
  principal: DirectoryScope,
  now: number,
  freshnessMs: number
) => {
  directoryScopeSchema.parse(principal);
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(freshnessMs) ||
    freshnessMs < 1 ||
    freshnessMs > 300_000
  ) {
    throw new Error('directory_invalid_clock');
  }
  return latestPublications(publications).flatMap((publication) => {
    const authority = authorities.find((candidate) =>
      enrolled(publication.snapshot, candidate)
    );
    if (!authority || !granted(principal, authority)) {
      return [];
    }
    const fresh = publicationFresh(publication, now, freshnessMs);
    return publication.snapshot.entries
      .filter(
        (entry) =>
          entry.tenantId === principal.tenantId &&
          entry.grantId === principal.grantId &&
          entry.actorId === principal.actorId
      )
      .map((entry) => ({
        ...entry,
        fresh,
        hostId: authority.hostId,
        hostIncarnation: authority.incarnation,
      }));
  });
};

/** Reachability and provider readiness are independent. A stored route alone is unknown. */
export const readDirectoryRows = (
  publications: readonly DirectoryPublication[],
  authorities: readonly DirectoryAuthority[],
  principal: DirectoryScope,
  now: number,
  freshnessMs: number
) =>
  scopedTargets(publications, authorities, principal, now, freshnessMs).map(
    (target) => ({
      ...principal,
      id: target.id,
      label: target.label,
      state: target.fresh ? ('unknown' as const) : ('offline' as const),
    })
  );

/** Both listing and sending require one current route. A fresh route does not establish readiness. */
const addressable = (
  publications: readonly DirectoryPublication[],
  authorities: readonly DirectoryAuthority[],
  principal: DirectoryScope,
  now: number,
  freshnessMs: number
) => {
  const targets = scopedTargets(
    publications,
    authorities,
    principal,
    now,
    freshnessMs
  ).filter((target) => target.fresh && target.state === 'active');
  const counts = new Map<string, number>();
  for (const { id } of targets) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return targets.filter(({ id }) => counts.get(id) === 1);
};

export const readDirectoryRecipients = (
  publications: readonly DirectoryPublication[],
  authorities: readonly DirectoryAuthority[],
  principal: DirectoryScope,
  now: number,
  freshnessMs: number
) =>
  addressable(publications, authorities, principal, now, freshnessMs).map(
    ({ id, label }) => ({ ...principal, id, label, state: 'unknown' as const })
  );

/** Private routing evidence is available only while station enrollment and its snapshot are current. */
export const resolveDirectoryTarget = (
  publications: readonly DirectoryPublication[],
  authorities: readonly DirectoryAuthority[],
  principal: DirectoryScope,
  conversationId: string,
  now: number,
  freshnessMs: number
) => {
  const target = addressable(
    publications,
    authorities,
    principal,
    now,
    freshnessMs
  ).find((candidate) => candidate.id === conversationId);
  if (!target) {
    throw new Error('directory_target_unavailable');
  }
  return {
    bindingGeneration: target.bindingGeneration,
    contractHash: target.contractHash,
    conversationId: target.id,
    hostId: target.hostId,
    hostIncarnation: target.hostIncarnation,
    id: target.id,
    routeFingerprint: target.routeFingerprint,
    state: target.state,
  };
};

/** The operator must attest that this grant is dedicated to the named mailbox. Counts confer no authority. */
export const resolveDedicatedDirectorySession = (
  publications: readonly DirectoryPublication[],
  authorities: readonly DirectoryAuthority[],
  principal: DirectoryScope,
  now: number,
  freshnessMs: number
) => {
  const sessions = authorities.flatMap((authority) =>
    authority.tenantId === principal.tenantId
      ? (authority.dedicatedSessions ?? [])
          .filter(
            (session) =>
              session.actorId === principal.actorId &&
              session.grantId === principal.grantId &&
              session.operatorReference.trim()
          )
          .map((session) => ({ ...session, authority }))
      : []
  );
  const [session] = sessions;
  if (sessions.length !== 1 || !session) {
    return null;
  }
  try {
    const current = resolveDirectoryTarget(
      publications,
      [session.authority],
      principal,
      session.conversationId,
      now,
      freshnessMs
    );
    const {
      bindingGeneration,
      conversationId,
      hostId,
      hostIncarnation,
      routeFingerprint,
    } = current;
    return {
      bindingGeneration,
      conversationId,
      hostId,
      hostIncarnation,
      routeFingerprint,
    };
  } catch {
    return null;
  }
};
