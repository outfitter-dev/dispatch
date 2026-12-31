import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';

import { createHostedJwtVerifier } from '../src/hosted/jwt.js';

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

test('verifies pinned EdDSA issuer tokens and rechecks the independently enrolled grant', async () => {
  const issuer = 'https://dis89-jwt.example/api/auth';
  const audience = 'https://dispatch.example/mcp';
  const jwksUrl = 'https://dis89-jwt.example/api/auth/jwks';
  const pair = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const requests: Request[] = [];
  const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      (input: URL | RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        return Promise.resolve(
          Response.json({
            keys: [{ ...jwk, alg: 'EdDSA', kid: 'test-key', use: 'sig' }],
          })
        );
      },
      { preconnect: fetch.preconnect }
    )
  );
  const sign = async (overrides: Record<string, unknown> = {}) => {
    const data = `${encode({ alg: 'EdDSA', kid: 'test-key', typ: 'at+jwt' })}.${encode({ aud: audience, client_id: 'client', exp: Math.floor(Date.now() / 1000) + 60, iss: issuer, jti: crypto.randomUUID(), scope: 'dispatch:inventory:read dispatch:other', sub: 'owner', ...overrides })}`;
    return `${data}.${Buffer.from(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(data))).toString('base64url')}`;
  };
  let active = true;
  let mappings = 0;
  let session: string | undefined;
  const verify = createHostedJwtVerifier({
    audience,
    issuer,
    jwksUrl,
    resolveGrant: (identity) => {
      mappings += 1;
      session = identity.oauthSessionHash;
      expect(identity.clientId).toBe('client');
      expect(identity.subject).toBe('owner');
      return Promise.resolve(
        active
          ? {
              actorId: 'actor',
              grantId: 'grant',
              scopes: ['dispatch:inventory:read', 'dispatch:ungranted'],
              tenantId: 'tenant',
            }
          : null
      );
    },
  });
  try {
    const token = await sign();
    const verified = await verify(token);
    expect(verified?.scopes).toEqual(['dispatch:inventory:read']);
    expect(
      await verify(await sign({ aud: 'https://other.example' }))
    ).toBeNull();
    expect(await verify(await sign({ exp: 1 }))).toBeNull();
    expect(await verify(`${token.slice(0, -8)}invalid!`)).toBeNull();
    expect(mappings).toBe(1);
    active = false;
    expect(await verify(token)).toBeNull();
    expect(mappings).toBe(2);
    expect(session).toBeUndefined();
    active = true;
    expect(await verify(await sign({ sid: 'interactive' }))).not.toBeNull();
    expect(session).toBe(
      createHash('sha256').update('interactive').digest('hex')
    );
    expect(await verify(await sign({ sid: '' }))).toBeNull();
    expect(mappings).toBe(3);
    expect(
      requests.every(
        (request) =>
          request.url === jwksUrl && !request.headers.has('authorization')
      )
    ).toBe(true);
  } finally {
    fetchMock.mockRestore();
  }
});
