import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
  createStagingGrantRegistry,
  resolveStagingGrant,
  stagingGrantsSchema,
} from '../fixtures/quiet-staging/grants.js';

const identity = {
  clientId: 'one-client',
  subject: 'one-person',
  tokenId: 'first',
};
const mapping = {
  actorId: 'actor',
  grantId: 'exclusive',
  scopes: ['dispatch:inventory:read'],
  tenantId: 'tenant',
};
const record = {
  ...mapping,
  active: true,
  clientId: identity.clientId,
  subject: identity.subject,
};
const oauthSessionHash = 'a'.repeat(64);

test('a removed enrollment cannot transfer a stored mailbox after a restart', () => {
  const db = new Database(':memory:');
  try {
    const grant = { ...record, oauthSessionHash };
    const first = createStagingGrantRegistry(db, 'issuer', [grant]);
    expect(first.grants()).toEqual([grant]);
    first.replaceGrants([]);
    const reopened = createStagingGrantRegistry(db, 'issuer', [grant]);
    expect(reopened.grants()).toEqual([]);
    const fresh = {
      ...grant,
      grantId: 'new',
      oauthSessionHash: 'b'.repeat(64),
    };
    expect(() =>
      reopened.replaceGrants([fresh, { ...grant, subject: 'other' }])
    ).toThrow('grant_owner_changed');
    expect(reopened.grants()).toEqual([]);
    reopened.replaceGrants([fresh]);
    expect(reopened.grants()).toEqual([fresh]);
    const otherIssuer = createStagingGrantRegistry(db, 'other', []);
    expect(otherIssuer.grants()).toEqual([]);
    expect(() => otherIssuer.replaceGrants([fresh])).toThrow(
      'grant_owner_changed'
    );
  } finally {
    db.close();
  }
});

test('interactive sign-in cannot borrow a machine enrollment or another login', () => {
  const person = { ...identity, oauthSessionHash };
  expect(resolveStagingGrant([record], person)).toBeNull();
  const grant = { ...record, oauthSessionHash };
  expect(resolveStagingGrant([grant], identity)).toBeNull();
  expect(
    resolveStagingGrant([grant], {
      ...person,
      oauthSessionHash: 'b'.repeat(64),
    })
  ).toBeNull();
  expect(
    resolveStagingGrant([grant], { ...person, oauthGrantId: 'other' })
  ).toBeNull();
  expect(
    resolveStagingGrant([grant], { ...person, tokenId: 'refreshed' })
  ).toEqual(mapping);
  expect(resolveStagingGrant([{ ...grant, active: false }], person)).toBeNull();
  expect(resolveStagingGrant([record], identity)).toEqual(mapping);
});

test('the operator registry rejects duplicate identities and aliasing an exclusive mailbox', () => {
  const grant = { ...record, oauthSessionHash };
  expect(stagingGrantsSchema.safeParse([grant]).success).toBe(true);
  expect(
    stagingGrantsSchema.safeParse([
      { ...grant, oauthSessionHash: 'raw-session' },
    ]).success
  ).toBe(false);
  expect(
    stagingGrantsSchema.safeParse([record, { ...record, grantId: 'second' }])
      .success
  ).toBe(false);
  expect(
    stagingGrantsSchema.safeParse([record, { ...record, subject: 'else' }])
      .success
  ).toBe(false);
  expect(
    stagingGrantsSchema.safeParse([grant, { ...record, grantId: 'separate' }])
      .success
  ).toBe(true);
});
