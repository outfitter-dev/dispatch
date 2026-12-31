import type { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { createContinuityGate, openContinuityWitness } from './continuity.js';
import { assertLocalHostIdle } from './host-owner.js';
import { hostIdentitySchema, hostScope } from './host-auth.js';
import type { HostIdentity } from './host-auth.js';

const fileKey = (db: Database) => {
  if (!db.filename || db.filename === ':memory:') {
    return null;
  }
  const file = lstatSync(db.filename, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n) {
    throw new Error('continuity_unavailable');
  }
  return `${file.dev}/${file.ino}`;
};

interface StationState {
  enabled: number;
  file_key: string;
  marker: string;
  phase: 'active' | 'sealed';
}

/** This operator-owned file stays outside the identity backup. A replacement
 * must be explicitly enrolled, even when it has an exact copy of a socket token. */
export const createStationControl = (
  control: Database,
  configuration: { gatewayOrigin: string; host: HostIdentity }
) => {
  const host = hostIdentitySchema.parse(configuration.host);
  const scope = hostScope(host);
  const { origin } = new URL(configuration.gatewayOrigin);
  const controlKey = fileKey(control);
  const witness = openContinuityWitness(control);
  const state = () => {
    try {
      if (fileKey(control) !== controlKey) {
        return null;
      }
      return control
        .query<
          StationState,
          [string, string, string | null]
        >(`SELECT i.enabled,i.file_key,w.marker,w.phase
        FROM hosted_ingress i JOIN hosted_witness w ON i.scope=w.scope
        WHERE i.scope=? AND i.origin=? AND i.control_key IS ?`)
        .get(scope, origin, controlKey);
    } catch {
      return null;
    }
  };
  const setEnabled = control.transaction((value: boolean) => {
    const current = state();
    if (!current || (value && current.phase !== 'sealed')) {
      throw new Error('station_not_sealed');
    }
    control.run('UPDATE hosted_ingress SET enabled=? WHERE scope=?', [
      Number(value),
      scope,
    ]);
  });
  const status = () => {
    const current = state();
    if (!current) {
      return { checkpoint: 'unavailable', ingress: 'unavailable' };
    }
    return {
      checkpoint: current.phase,
      ingress: current.enabled === 1 ? 'enabled' : 'disabled',
    };
  };
  const verifyIndependent = (data: Database) => {
    const key = fileKey(data);
    if (data === control || (key !== null && key === fileKey(control))) {
      throw new Error('independent_control_required');
    }
    return key;
  };
  return {
    async begin(data: Database) {
      const file = verifyIndependent(data);
      const current = state();
      if (current?.enabled !== 1) {
        throw new Error('ingress_disabled');
      }
      if (!file || current.file_key !== file) {
        throw new Error('continuity_unavailable');
      }
      let token: string | undefined;
      const gate = createContinuityGate(data, scope, (change) => {
        witness.exchange(change);
        if (change.action === 'claim') {
          token = change.next;
        }
      });
      const seal = await gate.begin();
      const owner = () => {
        const row = state();
        try {
          if (
            row?.phase === 'active' &&
            row.marker === token &&
            fileKey(data) === file
          ) {
            return row;
          }
        } catch {
          // Missing paths and aliases lose the claim even during shutdown.
        }
        return null;
      };
      const enabled = () => owner()?.enabled === 1;
      const finish = async () => {
        if (!owner()) {
          throw new Error('continuity_unavailable');
        }
        await seal();
      };
      if (!enabled()) {
        await finish();
        throw new Error('ingress_disabled');
      }
      return { enabled, finish };
    },
    disable: () => setEnabled.immediate(false),
    enable: () => setEnabled.immediate(true),
    async enroll(data: Database) {
      const file = verifyIndependent(data);
      if (!file) {
        throw new Error('identity_file_required');
      }
      assertLocalHostIdle(data, host);
      const has = (table: string) =>
        data
          .query("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'")
          .get(table);
      const { hostId, tenantId, incarnation } = host;
      if (
        (has('hosted_local_correspondence') &&
          data
            .query(
              'SELECT 1 FROM hosted_local_correspondence WHERE scope=? LIMIT 1'
            )
            .get(scope)) ||
        (has('hosted_directory_sequences') &&
          data
            .query(
              'SELECT 1 FROM hosted_directory_sequences WHERE host_id=? AND tenant_id=? AND incarnation=?'
            )
            .get(hostId, tenantId, incarnation))
      ) {
        throw new Error('new_incarnation_required');
      }
      await createContinuityGate(data, scope, (change) => {
        control
          .transaction(() => {
            witness.exchange(change);
            control.run(`CREATE TABLE IF NOT EXISTS hosted_ingress (
            scope TEXT PRIMARY KEY, origin TEXT NOT NULL, file_key TEXT NOT NULL, control_key TEXT,
            enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
          ) STRICT`);
            control.run(
              'INSERT INTO hosted_ingress(scope,origin,file_key,control_key,enabled) VALUES(?,?,?,?,0)',
              [scope, origin, file, controlKey]
            );
          })
          .immediate();
      }).enroll();
    },
    status,
  };
};
