import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../store/identity/errors.js';

const migrationFour = `
CREATE TABLE agent_authority_audit (
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  station_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex')),
  profile_key TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  operator_reference TEXT NOT NULL CHECK(
    length(trim(operator_reference)) > 0 AND
    length(operator_reference) <= 256
  ),
  authorized_at TEXT NOT NULL,
  PRIMARY KEY(conversation_id, generation),
  FOREIGN KEY(conversation_id, generation)
    REFERENCES runtime_bindings(conversation_id, generation)
) STRICT;

CREATE TRIGGER agent_authority_audit_exact_binding
BEFORE INSERT ON agent_authority_audit
WHEN NOT EXISTS (
  SELECT 1 FROM runtime_bindings
  WHERE conversation_id = NEW.conversation_id
    AND generation = NEW.generation
    AND station_id = NEW.station_id
    AND provider = NEW.provider
    AND profile_key = NEW.profile_key
    AND native_conversation_id = NEW.native_session_id
    AND bound_at = NEW.authorized_at
    AND authority = 'manage'
)
BEGIN
  SELECT RAISE(ABORT, 'agent authority audit must match manage binding');
END;

CREATE TRIGGER agent_authority_audit_no_update
BEFORE UPDATE ON agent_authority_audit
BEGIN
  SELECT RAISE(ABORT, 'agent authority audit is append-only');
END;

CREATE TRIGGER agent_authority_audit_no_delete
BEFORE DELETE ON agent_authority_audit
BEGIN
  SELECT RAISE(ABORT, 'agent authority audit is append-only');
END;
`;

export const migrateAdminDatabase = (
  database: Database
): Trails.Result<void, Trails.InternalError> => {
  try {
    database
      .transaction(() => {
        const applied = database
          .query<{ present: number }, [number]>(
            'SELECT 1 AS present FROM schema_migrations WHERE version = ?'
          )
          .get(4);
        if (applied !== null) {
          return;
        }
        database.run(migrationFour);
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (4, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        );
      })
      .immediate();
    return Trails.Result.ok();
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not migrate agent admin store', error)
    );
  }
};
