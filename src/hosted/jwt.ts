import { createHash } from 'node:crypto';
import { createJwtAdapter } from '@ontrails/permits/jwt';
import { z } from 'zod';

import type { VerifiedHostedGrant } from './auth.js';

const claimsSchema = z.object({
  client_id: z.string().min(1).max(2048),
  grant_id: z.string().min(1).max(256).optional(),
  jti: z.string().min(1).max(256),
  sid: z.string().min(1).max(256).optional(),
  sub: z.string().min(1).max(256),
});

export interface HostedTokenIdentity {
  readonly subject: string;
  readonly clientId: string;
  readonly oauthGrantId?: string;
  readonly oauthSessionHash?: string;
  readonly tokenId: string;
}
export interface HostedGrantMapping {
  readonly actorId: string;
  readonly grantId: string;
  readonly scopes: readonly string[];
  readonly tenantId: string;
}

/** Map verified issuer identities to a current, independently enrolled Dispatch grant. */
export const createHostedJwtVerifier = (options: {
  readonly issuer: string;
  readonly audience: string;
  readonly jwksUrl: string;
  readonly resolveGrant: (
    identity: HostedTokenIdentity
  ) => Promise<HostedGrantMapping | null>;
}) => {
  const jwks = new URL(options.jwksUrl);
  const issuer = new URL(options.issuer);
  if (
    jwks.protocol !== 'https:' ||
    jwks.origin !== issuer.origin ||
    jwks.username ||
    jwks.password ||
    jwks.hash ||
    jwks.search
  ) {
    throw new Error(
      'Use a pinned HTTPS JWKS endpoint on the trusted issuer origin'
    );
  }
  const adapter = createJwtAdapter({
    allowedAlgorithms: ['EdDSA'],
    audience: options.audience,
    clockSkewSeconds: 0,
    issuer: options.issuer,
    jwksUrl: options.jwksUrl,
  });
  return async (token: string): Promise<VerifiedHostedGrant | null> => {
    const verified = await adapter.authenticate({
      bearerToken: token,
      requestId: crypto.randomUUID(),
      surface: 'mcp',
    });
    if (
      verified.isErr() ||
      verified.value === null ||
      verified.value.expiresAt === undefined
    ) {
      return null;
    }
    // The adapter verified this exact signed payload before issuer-specific claims are read.
    const payload: unknown = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8')
    );
    const claims = claimsSchema.safeParse(payload);
    if (!claims.success) {
      return null;
    }
    const mapping = await options.resolveGrant({
      clientId: claims.data.client_id,
      oauthGrantId: claims.data.grant_id,
      oauthSessionHash: claims.data.sid
        ? createHash('sha256').update(claims.data.sid).digest('hex')
        : undefined,
      subject: claims.data.sub,
      tokenId: claims.data.jti,
    });
    if (mapping === null) {
      return null;
    }
    return {
      ...mapping,
      audience: options.audience,
      expiresAt: verified.value.expiresAt,
      issuer: options.issuer,
      scopes: mapping.scopes.filter((scope) =>
        verified.value?.scopes.includes(scope)
      ),
    };
  };
};
