import { describe, expect, test } from 'bun:test';
import { resolveStagingGrant } from './grants.js';
import type { StagingGrant } from './grants.js';

const machine: StagingGrant = {
  active: true,
  actorId: 'actor',
  clientId: 'client',
  grantId: 'local-grant',
  scopes: ['dispatch:message:read'],
  subject: 'subject',
  tenantId: 'tenant',
};
const identity = { clientId: 'client', subject: 'subject', tokenId: 'token' };
describe('staging issuer grant binding', () => {
  test('matches a dedicated machine client only when both issuer grant IDs are absent', () => {
    expect(resolveStagingGrant([machine], identity)?.grantId).toBe(
      'local-grant'
    );
    expect(
      resolveStagingGrant([machine], {
        ...identity,
        oauthGrantId: 'unexpected',
      })
    ).toBeNull();
  });
  test('requires the exact issuer grant when it is enrolled', () => {
    const enrolled = { ...machine, oauthGrantId: 'issued' };
    expect(
      resolveStagingGrant([enrolled], { ...identity, oauthGrantId: 'issued' })
        ?.grantId
    ).toBe('local-grant');
    expect(resolveStagingGrant([enrolled], identity)).toBeNull();
    expect(
      resolveStagingGrant([enrolled], {
        ...identity,
        oauthGrantId: 'different',
      })
    ).toBeNull();
  });
  test('denies revoked, ambiguous, and other-client or subject identities', () => {
    expect(
      resolveStagingGrant([{ ...machine, active: false }], identity)
    ).toBeNull();
    expect(resolveStagingGrant([machine, machine], identity)).toBeNull();
    expect(
      resolveStagingGrant([machine], { ...identity, clientId: 'other' })
    ).toBeNull();
    expect(
      resolveStagingGrant([machine], { ...identity, subject: 'other' })
    ).toBeNull();
  });
});
