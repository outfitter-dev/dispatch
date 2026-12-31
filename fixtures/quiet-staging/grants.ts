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
  seed: unknown
) => {
  db.run(
    'CREATE TABLE IF NOT EXISTS staging_grants (id INTEGER PRIMARY KEY CHECK(id = 1), grants TEXT NOT NULL) STRICT'
  );
  db.run(
    'CREATE TABLE IF NOT EXISTS staging_registry (id INTEGER PRIMARY KEY CHECK(id = 1), issuer TEXT NOT NULL) STRICT'
  );
  db.run(
    'CREATE TABLE IF NOT EXISTS staging_used_mailboxes (mailbox TEXT PRIMARY KEY) STRICT'
  );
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
  if (!configured.get()) {
    db.transaction(() => {
      db.run('INSERT INTO staging_registry VALUES (1, ?)', [issuer]);
      const prior = current.get();
      const values = prior
        ? recordsSchema.parse(JSON.parse(prior.grants))
        : stagingGrantsSchema.parse(seed);
      // Retire ambiguous legacy keys as well. Never pick a winner from duplicates.
      for (const value of values) {
        remember.run(mailboxKey(value));
      }
      save(stagingGrantsSchema.safeParse(values).data ?? []);
    }).immediate();
  }
  const grants = () =>
    configured.get()?.issuer === issuer
      ? stagingGrantsSchema.parse(JSON.parse(current.get()?.grants ?? '[]'))
      : [];
  const replace = db.transaction((values: StagingGrant[]) => {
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
