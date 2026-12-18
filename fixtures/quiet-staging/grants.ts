import { z } from 'zod';
import type { HostedTokenIdentity } from '../../src/hosted/jwt.js';

const identifier = z.string().min(1).max(256);
export const stagingGrantsSchema = z
  .array(
    z.strictObject({
      active: z.boolean(),
      actorId: identifier,
      clientId: z.string().min(1).max(2048),
      grantId: identifier,
      oauthGrantId: identifier.optional(),
      scopes: z
        .array(z.string().regex(/^dispatch:[a-z][a-z0-9:-]{0,127}$/))
        .max(100),
      subject: identifier,
      tenantId: identifier,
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
  const [match] = matches;
  if (matches.length !== 1 || !match) {
    return null;
  }
  const { tenantId, grantId, actorId, scopes } = match;
  return { actorId, grantId, scopes, tenantId };
};
