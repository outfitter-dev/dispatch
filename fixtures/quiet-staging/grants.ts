import { createHmac, randomBytes } from 'node:crypto';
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
    'CREATE TABLE IF NOT EXISTS staging_grant_owners (mailbox TEXT PRIMARY KEY, owner TEXT NOT NULL) STRICT'
  );
  db.run(
    'CREATE TABLE IF NOT EXISTS staging_registry (id INTEGER PRIMARY KEY CHECK(id = 1), salt TEXT NOT NULL) STRICT'
  );
  const current = db.query<{ grants: string }>(
    'SELECT grants FROM staging_grants WHERE id = 1'
  );
  const owner = db.query<{ owner: string }>(
    'SELECT owner FROM staging_grant_owners WHERE mailbox = ?'
  );
  // Keep the owner pseudonym local to one disposable namespace. Never copy
  // bearer credentials, login IDs or subject names into the ownership ledger.
  const registry = db
    .query<{ salt: string }>('SELECT salt FROM staging_registry WHERE id = 1')
    .get();
  const salt = registry?.salt ?? randomBytes(32).toString('hex');
  const digest = (grant: StagingGrant) =>
    createHmac('sha256', salt)
      .update(JSON.stringify([issuer, identityKey(grant)]))
      .digest('hex');
  const matches = (grant: StagingGrant) =>
    owner.get(mailboxKey(grant))?.owner === digest(grant);
  const write = (values: StagingGrant[]) => {
    for (const grant of values) {
      db.run(
        'INSERT OR IGNORE INTO staging_grant_owners (mailbox, owner) VALUES (?, ?)',
        [mailboxKey(grant), digest(grant)]
      );
      if (!matches(grant)) {
        throw new Error('grant_owner_changed');
      }
    }
    db.run('INSERT OR REPLACE INTO staging_grants(id, grants) VALUES (1, ?)', [
      JSON.stringify(values),
    ]);
  };
  if (!registry) {
    db.transaction(() => {
      db.run('INSERT INTO staging_registry VALUES (1, ?)', [salt]);
      const prior = current.get();
      if (!prior) {
        write(stagingGrantsSchema.parse(seed));
        return;
      }
      const validated = stagingGrantsSchema.safeParse(JSON.parse(prior.grants));
      if (validated.success) {
        write(validated.data);
      }
      // Leave invalid legacy rows inaccessible until the operator repairs them.
    }).immediate();
  }
  const replaceGrants = (input: unknown) =>
    db.transaction(write).immediate(stagingGrantsSchema.parse(input));
  const grants = () => {
    const values = stagingGrantsSchema.safeParse(
      JSON.parse(current.get()?.grants ?? '[]')
    ).data;
    return values?.every(matches) ? values : [];
  };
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
