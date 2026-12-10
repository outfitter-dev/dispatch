import { z } from 'zod';

const identifier = z.string().min(1).max(256);
const scope = z.string().regex(/^dispatch:[a-z][a-z0-9:-]{0,127}$/);

/** The verifier must check signature, resource audience and live grant revocation. */
export const verifiedHostedGrantSchema = z.strictObject({
  actorId: identifier,
  audience: z.url(),
  expiresAt: z.number().finite(),
  grantId: identifier,
  issuer: z.url(),
  scopes: z.array(scope).max(100),
  tenantId: identifier,
});

export type VerifiedHostedGrant = z.infer<typeof verifiedHostedGrantSchema>;
export type HostedPrincipal = Readonly<Omit<VerifiedHostedGrant, 'scopes'>> & {
  readonly scopes: readonly string[];
};

export interface HostedAuthenticationOptions {
  readonly audience: string;
  readonly issuer: string;
  readonly now?: () => number;
  /** Trusted issuer adapter. Never derive this value from model-supplied arguments. */
  readonly verifyAccessToken: (token: string) => Promise<unknown>;
}

const httpsUrl = (value: string): URL => {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  ) {
    throw new Error('Configure a trusted HTTPS issuer and resource');
  }
  return url;
};

export const createHostedAuthentication = (
  options: HostedAuthenticationOptions
) => {
  httpsUrl(options.issuer);
  const { issuer } = options;
  httpsUrl(options.audience);
  const { audience } = options;
  const now = options.now ?? Date.now;
  return {
    audience,
    async authenticate(
      authorization: string | null
    ): Promise<HostedPrincipal | null> {
      const token = authorization?.match(
        /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i
      )?.[1];
      if (!token || token.length > 8192) {
        return null;
      }
      try {
        const parsed = verifiedHostedGrantSchema.safeParse(
          await options.verifyAccessToken(token)
        );
        if (
          !parsed.success ||
          parsed.data.audience !== audience ||
          parsed.data.issuer !== issuer ||
          parsed.data.expiresAt <= now()
        ) {
          return null;
        }
        return Object.freeze({
          ...parsed.data,
          scopes: Object.freeze([...parsed.data.scopes]),
        });
      } catch {
        return null;
      }
    },
    issuer,
  };
};
