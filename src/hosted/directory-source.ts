import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';

import type { IdentityStore } from '../store/identity/store.js';
import type { RuntimeBinding } from '../store/identity/types.js';
import { directoryScopeSchema, directorySnapshotSchema } from './directory.js';
import type { DirectoryScope } from './directory.js';

import { hostIdentitySchema, hostedIdentifierSchema } from './host-auth.js';

const configurationSchema = hostIdentitySchema.extend({
  contractHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const enrollmentSchema = z.strictObject({
  actorId: hostedIdentifierSchema,
  conversationId: hostedIdentifierSchema,
  expectedGeneration: z.number().int().positive(),
  grantId: hostedIdentifierSchema,
  label: z.string().trim().min(1).max(128),
  operatorReference: z.string().trim().min(1).max(256),
});
interface GrantRow {
  actor_id: string;
  conversation_id: string;
  generation: number;
  grant_id: string;
  label: string;
}

/** Local operator API. Grant enrollment never follows from observation or a remote tool argument. */
export const createStudioDirectorySource = (
  identity: IdentityStore,
  configuration: z.infer<typeof configurationSchema>,
  inspectRoute?: (binding: RuntimeBinding) => 'active' | 'relink_required'
) => {
  const config = configurationSchema.parse(configuration);
  if (!identity.hasHost(config.hostId)) {
    throw new Error('directory_station_unavailable');
  }
  const database = identity.databaseConnection();
  // Legacy grants lack an incarnation. Leave them untouched and require
  // fresh explicit enrollment rather than assigning them to a replacement.
  database.exec(`CREATE TABLE IF NOT EXISTS hosted_directory_sources (
    host_id TEXT NOT NULL, tenant_id TEXT NOT NULL, salt TEXT NOT NULL,
    PRIMARY KEY(host_id,tenant_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS hosted_directory_sequences (
    host_id TEXT NOT NULL, tenant_id TEXT NOT NULL, incarnation TEXT NOT NULL,
    sequence INTEGER NOT NULL, PRIMARY KEY(host_id,tenant_id,incarnation)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS hosted_directory_enrollments (
    host_id TEXT NOT NULL, tenant_id TEXT NOT NULL, incarnation TEXT NOT NULL, grant_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
    generation INTEGER NOT NULL, label TEXT NOT NULL, operator_reference TEXT NOT NULL,
    PRIMARY KEY(host_id,tenant_id,incarnation,grant_id,actor_id,conversation_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS hosted_directory_actions (
    id INTEGER PRIMARY KEY, host_id TEXT NOT NULL, tenant_id TEXT NOT NULL, incarnation TEXT NOT NULL,
    grant_id TEXT NOT NULL, actor_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
    action TEXT NOT NULL, operator_reference TEXT NOT NULL
  ) STRICT;`);
  database
    .query('INSERT OR IGNORE INTO hosted_directory_sources VALUES (?,?,?)')
    .run(config.hostId, config.tenantId, randomBytes(32).toString('hex'));
  const source = database
    .query<{ salt: string }, [string, string]>(
      'SELECT salt FROM hosted_directory_sources WHERE host_id=? AND tenant_id=?'
    )
    .get(config.hostId, config.tenantId);
  if (!source) {
    throw new Error('directory_source_unavailable');
  }
  const { salt } = source;
  const currentBinding = (conversationId: string, generation: number) => {
    const result = identity.currentBinding(conversationId);
    if (result.isErr()) {
      throw result.error;
    }
    const binding = result.value;
    return binding &&
      binding.hostId === config.hostId &&
      binding.generation === generation &&
      binding.authority === 'manage' &&
      binding.endedAt === null
      ? binding
      : null;
  };
  const routeFingerprint = (binding: RuntimeBinding) =>
    createHmac('sha256', salt)
      .update(
        JSON.stringify([
          binding.hostId,
          config.incarnation,
          binding.conversationId,
          binding.provider,
          binding.profileKey,
          binding.nativeConversationId,
          binding.generation,
        ])
      )
      .digest('hex');
  const routeState = (binding: RuntimeBinding) =>
    inspectRoute?.(binding) ??
    (binding.profileKey === 'claude-project' ? 'relink_required' : 'active');
  const writeAudit = (
    grant: {
      grantId: string;
      actorId: string;
      conversationId: string;
      operatorReference: string;
    },
    action: string
  ) => {
    database
      .query(
        'INSERT INTO hosted_directory_actions (host_id,tenant_id,incarnation,grant_id,actor_id,conversation_id,action,operator_reference) VALUES (?,?,?,?,?,?,?,?)'
      )
      .run(
        config.hostId,
        config.tenantId,
        config.incarnation,
        grant.grantId,
        grant.actorId,
        grant.conversationId,
        action,
        grant.operatorReference
      );
  };
  const enroll = (input: z.infer<typeof enrollmentSchema>) => {
    const grant = enrollmentSchema.parse(input);
    database
      .transaction(() => {
        if (!currentBinding(grant.conversationId, grant.expectedGeneration)) {
          throw new Error('directory_target_unavailable');
        }
        database
          .query(`INSERT INTO hosted_directory_enrollments VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(host_id,tenant_id,incarnation,grant_id,actor_id,conversation_id) DO UPDATE SET
        generation=excluded.generation,label=excluded.label,operator_reference=excluded.operator_reference`)
          .run(
            config.hostId,
            config.tenantId,
            config.incarnation,
            grant.grantId,
            grant.actorId,
            grant.conversationId,
            grant.expectedGeneration,
            grant.label,
            grant.operatorReference
          );
        const count =
          database
            .query<{ count: number }, [string, string, string]>(
              'SELECT count(*) AS count FROM hosted_directory_enrollments WHERE host_id=? AND tenant_id=? AND incarnation=?'
            )
            .get(config.hostId, config.tenantId, config.incarnation)?.count ??
          101;
        if (count > 100) {
          throw new Error('directory_snapshot_limit');
        }
        writeAudit(grant, 'enroll');
      })
      .immediate();
  };
  const revoke = (
    input: Omit<
      z.infer<typeof enrollmentSchema>,
      'expectedGeneration' | 'label'
    >
  ) => {
    const grant = enrollmentSchema
      .omit({ expectedGeneration: true, label: true })
      .parse(input);
    database
      .transaction(() => {
        database
          .query(
            'DELETE FROM hosted_directory_enrollments WHERE host_id=? AND tenant_id=? AND incarnation=? AND grant_id=? AND actor_id=? AND conversation_id=?'
          )
          .run(
            config.hostId,
            config.tenantId,
            config.incarnation,
            grant.grantId,
            grant.actorId,
            grant.conversationId
          );
        writeAudit(grant, 'revoke');
      })
      .immediate();
  };
  const resolveLocalTarget = (
    principal: DirectoryScope,
    conversationId: string,
    generation: number,
    expectedFingerprint: string
  ) => {
    directoryScopeSchema.parse(principal);
    if (principal.tenantId !== config.tenantId) {
      throw new Error('directory_target_unavailable');
    }
    const grant = database
      .query<
        { generation: number },
        [string, string, string, string, string, string]
      >(
        'SELECT generation FROM hosted_directory_enrollments WHERE host_id=? AND tenant_id=? AND incarnation=? AND grant_id=? AND actor_id=? AND conversation_id=?'
      )
      .get(
        config.hostId,
        config.tenantId,
        config.incarnation,
        principal.grantId,
        principal.actorId,
        conversationId
      );
    const binding =
      grant && grant.generation === generation
        ? currentBinding(conversationId, generation)
        : null;
    if (
      !binding ||
      routeFingerprint(binding) !== expectedFingerprint ||
      routeState(binding) !== 'active'
    ) {
      throw new Error('directory_target_unavailable');
    }
    return binding;
  };
  const projection = () => {
    const grants = database
      .query<GrantRow, [string, string, string]>(
        'SELECT grant_id,actor_id,conversation_id,generation,label FROM hosted_directory_enrollments WHERE host_id=? AND tenant_id=? AND incarnation=? ORDER BY grant_id,actor_id,conversation_id'
      )
      .all(config.hostId, config.tenantId, config.incarnation);
    const entries = grants.flatMap((grant) => {
      const binding = currentBinding(grant.conversation_id, grant.generation);
      return binding
        ? [
            {
              actorId: grant.actor_id,
              bindingGeneration: binding.generation,
              contractHash: config.contractHash,
              grantId: grant.grant_id,
              id: grant.conversation_id,
              label: grant.label,
              routeFingerprint: routeFingerprint(binding),
              state: routeState(binding),
              tenantId: config.tenantId,
            },
          ]
        : [];
    });
    return { enrolled: grants.length, entries };
  };
  // A preview reads the same route decisions without consuming a sequence.
  const preview = () => {
    const { entries, enrolled } = projection();
    const active = entries.filter((entry) => entry.state === 'active').length;
    return {
      active,
      enrolled,
      omitted: enrolled - entries.length,
      relinkRequired: entries.length - active,
    };
  };
  const publish = (generatedAt: number) =>
    database
      .transaction(() => {
        const { entries } = projection();
        database
          .query(
            'INSERT INTO hosted_directory_sequences VALUES (?,?,?,1) ON CONFLICT(host_id,tenant_id,incarnation) DO UPDATE SET sequence=sequence+1'
          )
          .run(config.hostId, config.tenantId, config.incarnation);
        const sequence =
          database
            .query<{ sequence: number }, [string, string, string]>(
              'SELECT sequence FROM hosted_directory_sequences WHERE host_id=? AND tenant_id=? AND incarnation=?'
            )
            .get(config.hostId, config.tenantId, config.incarnation)
            ?.sequence ?? 0;
        return directorySnapshotSchema.parse({
          entries,
          generatedAt,
          hostId: config.hostId,
          incarnation: config.incarnation,
          sequence,
          tenantId: config.tenantId,
        });
      })
      .immediate();
  return { enroll, preview, publish, resolveLocalTarget, revoke };
};
