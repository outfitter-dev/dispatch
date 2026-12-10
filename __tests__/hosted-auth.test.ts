import { describe, expect, test } from 'bun:test';
import { createHostedAuthentication } from '../src/hosted/auth.js';

const grant = {
  actorId: 'actor-a',
  audience: 'https://dispatch.example/mcp',
  expiresAt: Date.now() + 60_000,
  grantId: 'grant-a',
  issuer: 'https://issuer.example',
  scopes: ['dispatch:inventory:read'],
  tenantId: 'tenant-a',
};
const createAuth = (value: unknown = grant) =>
  createHostedAuthentication({
    audience: grant.audience,
    issuer: grant.issuer,
    verifyAccessToken: () => Promise.resolve(value),
  });

describe('hosted OAuth boundary', () => {
  test('accepts only a verified active grant and derives identity outside args', async () => {
    const result = await createAuth().authenticate('Bearer token');
    expect(result?.actorId).toBe('actor-a');
    expect(result?.grantId).toBe('grant-a');
    expect(await createAuth().authenticate('bearer token')).not.toBeNull();
    expect(await createAuth().authenticate(null)).toBeNull();
    expect(await createAuth().authenticate('Basic token')).toBeNull();
  });
  test('refuses expired, wrong-audience, wrong-issuer, missing and malformed grants', async () => {
    for (const value of [
      null,
      {},
      { ...grant, expiresAt: Date.now() - 1 },
      { ...grant, audience: 'other' },
      { ...grant, issuer: 'https://other.example' },
      { ...grant, actorId: '' },
      { ...grant, scopes: ['*'] },
    ]) {
      expect(await createAuth(value).authenticate('Bearer token')).toBeNull();
    }
  });
  test('rechecks revocation and fails closed on issuer errors', async () => {
    let active = true;
    const auth = createHostedAuthentication({
      audience: grant.audience,
      issuer: grant.issuer,
      verifyAccessToken: () => Promise.resolve(active ? grant : null),
    });
    expect(await auth.authenticate('Bearer token')).not.toBeNull();
    active = false;
    expect(await auth.authenticate('Bearer token')).toBeNull();
    const broken = createHostedAuthentication({
      audience: grant.audience,
      issuer: grant.issuer,
      verifyAccessToken: () => Promise.reject(new Error('issuer unavailable')),
    });
    expect(await broken.authenticate('Bearer token')).toBeNull();
  });
});
