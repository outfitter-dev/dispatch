import type { Database } from 'bun:sqlite';

const migrationOne = `
CREATE TABLE stations (
  id TEXT PRIMARY KEY CHECK(
    substr(id, 1, 3) = 'st_' AND
    length(id) = 29 AND
    substr(id, 4, 1) GLOB '[0-7]' AND
    substr(id, 4) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'
  ),
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE conversations (
  id TEXT PRIMARY KEY CHECK(
    substr(id, 1, 3) = 'rs_' AND
    length(id) = 29 AND
    substr(id, 4, 1) GLOB '[0-7]' AND
    substr(id, 4) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'
  ),
  station_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex')),
  parent_id TEXT,
  created_at TEXT NOT NULL,
  CHECK(parent_id IS NULL OR parent_id <> id),
  UNIQUE(station_id, provider, id),
  FOREIGN KEY(station_id) REFERENCES stations(id),
  FOREIGN KEY(station_id, provider, parent_id)
    REFERENCES conversations(station_id, provider, id)
) STRICT;

CREATE INDEX conversations_parent ON conversations(parent_id);

CREATE TABLE native_keys (
  station_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex')),
  profile_key TEXT NOT NULL,
  native_conversation_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY(station_id, provider, profile_key, native_conversation_id),
  UNIQUE(
    station_id,
    provider,
    profile_key,
    native_conversation_id,
    conversation_id
  ),
  FOREIGN KEY(station_id) REFERENCES stations(id),
  FOREIGN KEY(station_id, provider, conversation_id)
    REFERENCES conversations(station_id, provider, id)
) STRICT;

CREATE INDEX native_keys_conversation ON native_keys(conversation_id);

CREATE TABLE aliases (
  station_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex')),
  alias_norm TEXT NOT NULL,
  alias_display TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(station_id, provider, alias_norm),
  FOREIGN KEY(station_id) REFERENCES stations(id),
  FOREIGN KEY(station_id, provider, conversation_id)
    REFERENCES conversations(station_id, provider, id)
) STRICT;

CREATE INDEX aliases_conversation ON aliases(conversation_id);

CREATE TABLE runtime_bindings (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  generation INTEGER NOT NULL CHECK(generation > 0),
  station_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  profile_key TEXT NOT NULL,
  native_conversation_id TEXT NOT NULL,
  rex_server TEXT,
  rex_instance_id TEXT,
  rex_session_id TEXT,
  rex_block_id TEXT,
  process_pid INTEGER,
  authority TEXT NOT NULL CHECK(authority IN ('observe', 'manage')),
  bound_at TEXT NOT NULL,
  ended_at TEXT,
  is_current INTEGER NOT NULL CHECK(is_current IN (0, 1)),
  PRIMARY KEY(conversation_id, generation),
  FOREIGN KEY(
    station_id,
    provider,
    profile_key,
    native_conversation_id,
    conversation_id
  ) REFERENCES native_keys(
    station_id,
    provider,
    profile_key,
    native_conversation_id,
    conversation_id
  )
) STRICT;

CREATE UNIQUE INDEX runtime_bindings_current
  ON runtime_bindings(conversation_id) WHERE is_current = 1;
`;

export const migrateIdentityDatabase = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT
  `);
  database
    .transaction(() => {
      const row = database
        .query<{ version: number }, []>(
          'SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1'
        )
        .get();
      if ((row?.version ?? 0) >= 1) {
        return;
      }
      database.run(migrationOne);
      database.run(
        "INSERT INTO schema_migrations(version, applied_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
      );
    })
    .immediate();
};
