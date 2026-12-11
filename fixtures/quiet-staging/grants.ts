import { z } from 'zod';
import type { HostedTokenIdentity } from '../../src/hosted/jwt.js';

const identifier = z.string().min(1).max(256);
export const stagingGrantsSchema = z
  .array(
    z.strictObject({
      active: z.boolean(),
      subject: identifier,
      clientId: z.string().min(1).max(2048),
      oauthGrantId: identifier.optional(),
      tenantId: identifier,
      grantId: identifier,
      actorId: identifier,
      scopes: z
        .array(z.string().regex(/^dispatch:[a-z][a-z0-9:-]{0,127}$/))
        .max(100),
    })
  )
  .max(100);
export type StagingGrant = z.infer<typeof stagingGrantsSchema>[number];

/** An omitted OAuth grant identifier identifies only the dedicated machine flow. */
export const resolveStagingGrant = (
  records: readonly StagingGrant[],
  identity: HostedTokenIdentity
) => {
  const matches = records.filter(
    (grant) =>
      grant.active &&
      grant.subject === identity.subject &&
      grant.clientId === identity.clientId &&
      grant.oauthGrantId === identity.oauthGrantId
  );
  if (matches.length !== 1) return null;
  const { tenantId, grantId, actorId, scopes } = matches[0]!;
  return { tenantId, grantId, actorId, scopes };
};
