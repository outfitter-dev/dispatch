import { createHash, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

// An identity must have the same bytes for lookup, ownership and publication.
export const hostedIdentifierSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim() === value);
export const hostIdentitySchema = z.strictObject({
  hostId: hostedIdentifierSchema,
  incarnation: hostedIdentifierSchema,
  tenantId: hostedIdentifierSchema,
});
export type HostIdentity = z.infer<typeof hostIdentitySchema>;
const credentialSchema = z.strictObject({
  expiresAt: z.number().int().positive(),
  host: hostIdentitySchema,
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type HostCredential = z.infer<typeof credentialSchema>;
export interface HostSession {
  readonly host: HostIdentity;
  assertCurrent(): void;
}

/** Credentials are configured out of band and contain only a SHA-256 token verifier. */
export const createHostAuthenticator =
  (records: () => readonly HostCredential[], now = Date.now) =>
  (request: Request): HostSession | null => {
    const header = request.headers.get('authorization');
    if (!header?.startsWith('Bearer ') || header.length > 4096) {
      return null;
    }
    const verifier = createHash('sha256').update(header.slice(7)).digest();
    const lookup = () => {
      const matching = records()
        .map((record) => credentialSchema.parse(record))
        .filter(
          (record) =>
            record.expiresAt > now() &&
            timingSafeEqual(Buffer.from(record.tokenHash, 'hex'), verifier)
        );
      return matching.length === 1 ? matching[0] : undefined;
    };
    const record = lookup();
    if (!record) {
      return null;
    }
    const host = Object.freeze({ ...record.host });
    return {
      assertCurrent() {
        const current = lookup();
        if (!current || JSON.stringify(current.host) !== JSON.stringify(host)) {
          throw new Error('host_unavailable');
        }
      },
      host,
    };
  };

export const hostScope = (host: HostIdentity) =>
  createHash('sha256')
    .update(JSON.stringify([host.tenantId, host.hostId, host.incarnation]))
    .digest('hex');

/** A directory publication cannot extend a credential or resolve an ambiguous verifier. */
export const eligibleHosts = <T extends HostIdentity>(
  authorities: readonly T[],
  records: readonly HostCredential[],
  now: number
) => {
  const scopes = new Map<string, string | null>();
  for (const raw of records) {
    const record = credentialSchema.parse(raw);
    if (record.expiresAt > now) {
      scopes.set(
        record.tokenHash,
        scopes.has(record.tokenHash) ? null : hostScope(record.host)
      );
    }
  }
  const current = new Set(scopes.values());
  return authorities.filter((host) => current.has(hostScope(host)));
};
