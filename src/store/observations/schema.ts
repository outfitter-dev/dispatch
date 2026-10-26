import type { Database } from 'bun:sqlite';

const migrationTwo = `
CREATE TABLE observation_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL UNIQUE,
  station_id TEXT NOT NULL REFERENCES stations(id),
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex')),
  profile_key TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE observation_source_generations (
  source_id INTEGER NOT NULL REFERENCES observation_sources(id),
  generation INTEGER NOT NULL CHECK(generation > 0),
  device TEXT NOT NULL,
  inode TEXT NOT NULL,
  head_fingerprint TEXT NOT NULL,
  length INTEGER NOT NULL CHECK(length >= 0),
  cursor_offset INTEGER NOT NULL CHECK(cursor_offset >= 0),
  checkpoint_hash TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  is_current INTEGER NOT NULL CHECK(is_current IN (0, 1)),
  PRIMARY KEY(source_id, generation)
) STRICT;

CREATE UNIQUE INDEX observation_source_generation_current
  ON observation_source_generations(source_id) WHERE is_current = 1;

CREATE TABLE observation_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT REFERENCES conversations(id),
  source_id INTEGER REFERENCES observation_sources(id),
  source_generation INTEGER,
  byte_start INTEGER,
  byte_end INTEGER,
  record_hash TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('disconnect', 'gap', 'native', 'rex')),
  event_name TEXT NOT NULL,
  provider TEXT CHECK(provider IN ('claude', 'codex')),
  captured_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  CHECK(
    (source_generation IS NULL AND byte_start IS NULL AND byte_end IS NULL AND record_hash IS NULL) OR
    (source_id IS NOT NULL AND source_generation IS NOT NULL AND byte_start IS NOT NULL AND byte_end IS NOT NULL AND record_hash IS NOT NULL)
  ),
  FOREIGN KEY(source_id, source_generation)
    REFERENCES observation_source_generations(source_id, generation)
) STRICT;

CREATE UNIQUE INDEX observation_event_source_replay
  ON observation_events(source_id, source_generation, byte_start, record_hash)
  WHERE source_generation IS NOT NULL;
CREATE INDEX observation_events_conversation_sequence
  ON observation_events(conversation_id, sequence);
CREATE INDEX observation_events_source_sequence
  ON observation_events(source_id, sequence);

CREATE TABLE observation_source_receipts (
  source_id INTEGER NOT NULL,
  source_generation INTEGER NOT NULL,
  byte_start INTEGER NOT NULL CHECK(byte_start >= 0),
  byte_end INTEGER NOT NULL CHECK(byte_end > byte_start),
  record_hash TEXT NOT NULL,
  event_sequence INTEGER REFERENCES observation_events(sequence),
  PRIMARY KEY(source_id, source_generation, byte_start, record_hash),
  FOREIGN KEY(source_id, source_generation)
    REFERENCES observation_source_generations(source_id, generation)
) STRICT;

CREATE TABLE observation_projection_sources (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  source_id INTEGER NOT NULL REFERENCES observation_sources(id),
  first_sequence INTEGER NOT NULL,
  PRIMARY KEY(conversation_id, source_id)
) STRICT;

CREATE TABLE observation_projections (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
  activity TEXT NOT NULL CHECK(activity IN ('working', 'boundary', 'interrupted', 'unknown')),
  activity_at TEXT,
  activity_sequence INTEGER,
  presence TEXT NOT NULL CHECK(presence IN ('present', 'absent', 'unknown')),
  presence_at TEXT,
  presence_sequence INTEGER,
  attention TEXT NOT NULL CHECK(attention IN ('observed', 'unknown')),
  attention_at TEXT,
  attention_sequence INTEGER,
  attention_notification_type TEXT,
  last_observed_at TEXT,
  last_sequence INTEGER NOT NULL,
  health TEXT NOT NULL CHECK(health IN ('healthy', 'degraded')),
  degraded_at TEXT,
  last_gap_sequence INTEGER
) STRICT;
`;

export const migrateObservationDatabase = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT
  `);
  database
    .transaction(() => {
      const applied = database
        .query<{ present: number }, []>(
          'SELECT 1 AS present FROM schema_migrations WHERE version = 2'
        )
        .get();
      if (applied !== null) {
        return;
      }
      database.run(migrationTwo);
      database.run(
        "INSERT INTO schema_migrations(version, applied_at) VALUES (2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
      );
    })
    .immediate();
};
