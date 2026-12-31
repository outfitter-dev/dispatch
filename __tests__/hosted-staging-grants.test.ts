import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createHostedCorrespondence } from '../src/hosted/correspondence.js';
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

const legacy = (values: unknown[]) => {
  const db = new Database(':memory:');
  db.run(
    'CREATE TABLE staging_grants (id INTEGER PRIMARY KEY CHECK(id = 1), grants TEXT NOT NULL) STRICT'
  );
  db.run('INSERT INTO staging_grants VALUES (1, ?)', [JSON.stringify(values)]);
  return db;
};

test('a legacy mapping with no recorded issuer cannot be assigned to the configured issuer', () => {
  for (const values of [[record], [record, { ...record, subject: 'alias' }]]) {
    const db = legacy(values);
    try {
      expect(() => createStagingGrantRegistry(db, 'issuer', [record])).toThrow(
        'unverified_grant_history'
      );
      expect(db.query('SELECT grants FROM staging_grants').get()).toEqual({
        grants: JSON.stringify(values),
      });
    } finally {
      db.close();
    }
  }
});

test('removing a legacy grant before upgrade cannot transfer a queued operation to another login', () => {
  const db = legacy([]);
  try {
    const host = {
      hostId: 'station',
      incarnation: 'first',
      tenantId: mapping.tenantId,
    };
    const mailbox = createHostedCorrespondence({
      database: db,
      now: () => Date.parse('2026-12-31T10:00:00Z'),
      resolveSender: () => ({
        bindingGeneration: 1,
        conversationId: 'origin',
        routeFingerprint: 'b'.repeat(64),
      }),
      resolveTarget: () => ({
        bindingGeneration: 1,
        contractHash: 'contract',
        hostId: host.hostId,
        hostIncarnation: host.incarnation,
        id: 'target',
        routeFingerprint: 'c'.repeat(64),
      }),
    });
    const receipt = mailbox.admit(
      { ...mapping, sessionMarker: 'session' },
      'proof',
      {
        body: 'private fixture',
        expiresAt: '2026-12-31T10:10:00.000Z',
        operationKey: 'pending',
        targetId: 'target',
      }
    );
    expect(mailbox.pending(host, 1)[0]?.receipt.id).toBe(receipt.id);
    for (const seed of [[], [{ ...record, subject: 'replacement' }]]) {
      expect(() => createStagingGrantRegistry(db, 'issuer', seed)).toThrow(
        'unverified_grant_history'
      );
    }
    expect(db.query('SELECT grants FROM staging_grants').get()).toEqual({
      grants: '[]',
    });
    expect(mailbox.pending(host, 1)[0]?.receipt.id).toBe(receipt.id);
  } finally {
    db.close();
  }
});

test('an incomplete registry cannot reseed deleted or reassigned mailboxes', () => {
  for (const sql of [
    'DELETE FROM staging_registry',
    'DROP TABLE staging_used_mailboxes',
    'DELETE FROM staging_used_mailboxes',
    'DELETE FROM staging_grants',
  ]) {
    const db = new Database(':memory:');
    try {
      createStagingGrantRegistry(db, 'issuer', [record]).replaceGrants([]);
      db.run(sql);
      expect(() => createStagingGrantRegistry(db, 'issuer', [record])).toThrow(
        'unverified_grant_history'
      );
    } finally {
      db.close();
    }
  }
});

test('a continuity table alone cannot authorize reseeding after a restart', () => {
  const db = new Database(':memory:');
  try {
    db.run('CREATE TABLE hosted_continuity (marker TEXT)');
    expect(() => createStagingGrantRegistry(db, 'issuer', [record])).toThrow(
      'unverified_grant_history'
    );
    db.run('CREATE TABLE staging_directory (host TEXT)');
    expect(() =>
      createStagingGrantRegistry(db, 'issuer', [record], true)
    ).toThrow('unverified_grant_history');
  } finally {
    db.close();
  }
});

test('a partial host queue cannot seed a fresh login', () => {
  const db = new Database(':memory:');
  try {
    db.run('CREATE TABLE hosted_host_deliveries (envelope TEXT)');
    expect(() => createStagingGrantRegistry(db, 'issuer', [record])).toThrow(
      'unverified_grant_history'
    );
  } finally {
    db.close();
  }
});

test('deletion leaves only the mailbox tuple and an incomplete retirement history blocks reuse', () => {
  const db = new Database(':memory:');
  try {
    const registry = createStagingGrantRegistry(db, 'issuer', []);
    registry.replaceGrants([{ ...record, oauthSessionHash }]);
    registry.replaceGrants([]);
    expect(db.query('SELECT * FROM staging_used_mailboxes').all()).toEqual([
      {
        mailbox: JSON.stringify([
          record.tenantId,
          record.grantId,
          record.actorId,
        ]),
      },
    ]);
    db.run('DELETE FROM staging_used_mailboxes');
    expect(() =>
      registry.replaceGrants([{ ...record, subject: 'replacement' }])
    ).toThrow('unverified_grant_history');
    expect(registry.grants()).toEqual([]);
  } finally {
    db.close();
  }
});

test('scope updates preserve the owner but deleting the grant permanently retires the key', () => {
  const db = new Database(':memory:');
  try {
    const registry = createStagingGrantRegistry(db, 'issuer', [record]);
    registry.replaceGrants([{ ...record, active: false, scopes: [] }]);
    expect(resolveStagingGrant(registry.grants(), identity)).toBeNull();
    registry.replaceGrants([record]);
    expect(resolveStagingGrant(registry.grants(), identity)).toEqual(mapping);
    registry.replaceGrants([]);
    expect(() => registry.replaceGrants([record])).toThrow(
      'grant_owner_changed'
    );
  } finally {
    db.close();
  }
});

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
