import { z } from 'zod';
import type { HostedTokenIdentity } from '../../src/hosted/jwt.js';
import type { HostedSqlDatabase } from '../../src/hosted/sql.js';

const mailboxKey = (grant: StagingGrant) =>
  JSON.stringify([grant.tenantId, grant.grantId, grant.actorId]);
const identityKey = (grant: StagingGrant) =>
  JSON.stringify([
    grant.subject,
    grant.clientId,
    grant.oauthGrantId,
    grant.oauthSessionHash,
  ]);

const identifier = z.string().min(1).max(256);
const recordsSchema = z
  .array(
    z.strictObject({
      active: z.boolean(),
      actorId: identifier,
      clientId: z.string().min(1).max(2048),
      grantId: identifier,
      oauthGrantId: identifier.optional(),
      oauthSessionHash: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      scopes: z
        .array(z.string().regex(/^dispatch:[a-z][a-z0-9:-]{0,127}$/))
        .max(100),
      subject: identifier,
      tenantId: identifier,
    })
  )
  .max(100);
export type StagingGrant = z.infer<typeof recordsSchema>[number];
export const stagingGrantsSchema = recordsSchema.refine((grants) => {
  const identities = grants.map(identityKey);
  const mailboxes = grants.map(mailboxKey);
  return (
    new Set(identities).size === grants.length &&
    new Set(mailboxes).size === grants.length
  );
}, 'Each issuer identity and exclusive mailbox must have a single enrollment');

/** Removing a grant must never transfer existing receipts or pending work to a new login. */
export const createStagingGrantRegistry = (
  db: HostedSqlDatabase,
  issuer: string,
  seed: unknown,
  newlyEnrolled = false
) => {
  // A legacy grants row never pinned the issuer and can be empty after
  // deletion while receipts, pending work or link capabilities still exist.
  // Only seed a fresh namespace. Never infer ownership from its current login.
  const tables = new Set(
    db
      .query<{
        name: string;
      }>(`SELECT name FROM sqlite_master WHERE type='table' AND
    (name GLOB 'staging_*' OR name GLOB 'hosted_*')`)
      .all()
      .map(({ name }) => name)
  );
  // Only initial operator enrollment creates a checkpoint before this registry.
  // A restart must find the complete registry, even if only that table survives.
  if (newlyEnrolled) {
    tables.delete('hosted_continuity');
  }
  if (tables.size === 0) {
    const values = stagingGrantsSchema.parse(seed);
    db.transaction(() => {
      db.run(
        'CREATE TABLE staging_grants (id INTEGER PRIMARY KEY CHECK(id = 1), grants TEXT NOT NULL) STRICT'
      );
      db.run(
        'CREATE TABLE staging_registry (id INTEGER PRIMARY KEY CHECK(id = 1), issuer TEXT NOT NULL, mailbox_count INTEGER NOT NULL) STRICT'
      );
      db.run(
        'CREATE TABLE staging_used_mailboxes (mailbox TEXT PRIMARY KEY) STRICT'
      );
      db.run('INSERT INTO staging_registry VALUES (1, ?, ?)', [
        issuer,
        values.length,
      ]);
      db.run('INSERT INTO staging_grants VALUES (1, ?)', [
        JSON.stringify(values),
      ]);
      for (const value of values) {
        db.run('INSERT INTO staging_used_mailboxes VALUES (?)', [
          mailboxKey(value),
        ]);
      }
    }).immediate();
  } else if (
    !tables.has('staging_grants') ||
    !tables.has('staging_registry') ||
    !tables.has('staging_used_mailboxes')
  ) {
    throw new Error('unverified_grant_history');
  }
  const current = db.query<{ grants: string }>(
    'SELECT grants FROM staging_grants WHERE id = 1'
  );
  const configured = db.query<{ issuer: string }>(
    'SELECT issuer FROM staging_registry WHERE id = 1'
  );
  const used = db.query(
    'SELECT 1 FROM staging_used_mailboxes WHERE mailbox = ?'
  );
  const remember = db.query(
    'INSERT OR IGNORE INTO staging_used_mailboxes VALUES (?)'
  );
  const save = (values: StagingGrant[]) => {
    db.run('INSERT OR REPLACE INTO staging_grants(id, grants) VALUES (1, ?)', [
      JSON.stringify(values),
    ]);
  };
  // A missing retirement row can transfer old work just as easily as a
  // missing table. Check the count on open and before operator changes.
  const complete = db.query(
    'SELECT 1 FROM staging_registry WHERE id = 1 AND mailbox_count = (SELECT count(*) FROM staging_used_mailboxes)'
  );
  const requireHistory = () => {
    if (!complete.get() || !current.get()) {
      throw new Error('unverified_grant_history');
    }
  };
  requireHistory();
  const grants = () =>
    configured.get()?.issuer === issuer
      ? stagingGrantsSchema.parse(JSON.parse(current.get()?.grants ?? '[]'))
      : [];
  const replace = db.transaction((values: StagingGrant[]) => {
    requireHistory();
    if (configured.get()?.issuer !== issuer) {
      throw new Error('grant_owner_changed');
    }
    // Compare issuer identifiers only while enrolled. After removal retain
    // just the local mailbox key, with no login identifier or credential digest.
    const owners = new Map(
      grants().map((grant) => [mailboxKey(grant), identityKey(grant)])
    );
    for (const value of values) {
      const mailbox = mailboxKey(value);
      if (used.get(mailbox) && owners.get(mailbox) !== identityKey(value)) {
        throw new Error('grant_owner_changed');
      }
      remember.run(mailbox);
    }
    db.run(
      'UPDATE staging_registry SET mailbox_count = (SELECT count(*) FROM staging_used_mailboxes) WHERE id = 1'
    );
    save(values);
  });
  const replaceGrants = (input: unknown) =>
    replace.immediate(stagingGrantsSchema.parse(input));
  return { grants, replaceGrants };
};

/** Signed grant and session identifiers are exact constraints, never wildcards. */
export const resolveStagingGrant = (
  records: readonly StagingGrant[],
  identity: HostedTokenIdentity
) => {
  const matches = records.filter(
    (grant) =>
      grant.active &&
      grant.subject === identity.subject &&
      grant.clientId === identity.clientId &&
      grant.oauthGrantId === identity.oauthGrantId &&
      grant.oauthSessionHash === identity.oauthSessionHash
  );
  const [match] = matches;
  if (matches.length !== 1 || !match) {
    return null;
  }
  const { tenantId, grantId, actorId, scopes } = match;
  return { actorId, grantId, scopes, tenantId };
};
