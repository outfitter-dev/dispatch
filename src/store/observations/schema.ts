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

const migrationFive = `
CREATE TABLE observation_projection_gaps (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  scope TEXT NOT NULL,
  source_id INTEGER REFERENCES observation_sources(id),
  gap_sequence INTEGER NOT NULL REFERENCES observation_events(sequence),
  captured_at TEXT NOT NULL,
  PRIMARY KEY(conversation_id, scope),
  CHECK(
    (source_id IS NULL AND scope = 'global:' || gap_sequence) OR
    (source_id IS NOT NULL AND scope = 'source:' || source_id)
  )
) STRICT;

WITH source_gap_targets AS (
  SELECT projection_source.conversation_id, gap.source_id, gap.sequence
  FROM observation_events AS gap
  JOIN observation_projection_sources AS projection_source
    ON projection_source.source_id = gap.source_id
   AND gap.sequence >= projection_source.first_sequence
  WHERE gap.conversation_id IS NULL
    AND gap.kind IN ('gap', 'disconnect')
  UNION
  SELECT gap.conversation_id, gap.source_id, gap.sequence
  FROM observation_events AS gap
  WHERE gap.conversation_id IS NOT NULL
    AND gap.source_id IS NOT NULL
    AND gap.kind IN ('gap', 'disconnect')
),
unresolved_source_gaps AS (
  SELECT target.conversation_id, target.source_id,
    max(target.sequence) AS gap_sequence
  FROM source_gap_targets AS target
  WHERE NOT EXISTS (
    SELECT 1 FROM observation_events AS native
    WHERE native.conversation_id = target.conversation_id
      AND native.source_id = target.source_id
      AND native.kind = 'native'
      AND native.sequence > target.sequence
  )
  GROUP BY target.conversation_id, target.source_id
)
INSERT INTO observation_projection_gaps(
  conversation_id, scope, source_id, gap_sequence, captured_at
)
SELECT unresolved.conversation_id, 'source:' || unresolved.source_id,
  unresolved.source_id, unresolved.gap_sequence, gap.captured_at
FROM unresolved_source_gaps AS unresolved
JOIN observation_events AS gap ON gap.sequence = unresolved.gap_sequence;

INSERT INTO observation_projection_gaps(
  conversation_id, scope, source_id, gap_sequence, captured_at
)
SELECT gap.conversation_id, 'global:' || gap.sequence, NULL,
  gap.sequence, gap.captured_at
FROM observation_events AS gap
WHERE gap.conversation_id IS NOT NULL
  AND gap.source_id IS NULL
  AND gap.kind IN ('gap', 'disconnect')
  AND NOT EXISTS (
    SELECT 1 FROM observation_events AS native
    WHERE native.conversation_id = gap.conversation_id
      AND native.kind = 'native'
      AND (
        native.captured_at > gap.captured_at OR
        (native.captured_at = gap.captured_at AND native.sequence > gap.sequence)
      )
  );

UPDATE observation_projections
SET health = CASE
      WHEN EXISTS (
        SELECT 1 FROM observation_projection_gaps AS gap
        WHERE gap.conversation_id = observation_projections.conversation_id
      ) THEN 'degraded'
      ELSE 'healthy'
    END,
    degraded_at = (
      SELECT captured_at FROM observation_projection_gaps AS gap
      WHERE gap.conversation_id = observation_projections.conversation_id
      ORDER BY gap_sequence DESC LIMIT 1
    ),
    last_gap_sequence = (
      SELECT max(gap_sequence) FROM observation_projection_gaps AS gap
      WHERE gap.conversation_id = observation_projections.conversation_id
    );
`;

const migrationEight = `
ALTER TABLE observation_projections
  ADD COLUMN completion_seq INTEGER NOT NULL DEFAULT 0 CHECK(completion_seq >= 0);

ALTER TABLE observation_projections
  ADD COLUMN last_seen_completion_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_seen_completion_seq >= 0);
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
      const observationStore = database
        .query<{ present: number }, []>(
          'SELECT 1 AS present FROM schema_migrations WHERE version = 2'
        )
        .get();
      if (observationStore === null) {
        database.run(migrationTwo);
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        );
      }
      const projectionGaps = database
        .query<{ present: number }, []>(
          'SELECT 1 AS present FROM schema_migrations WHERE version = 5'
        )
        .get();
      if (projectionGaps === null) {
        database.run(migrationFive);
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (5, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        );
      }
      const completionTracking = database
        .query<{ present: number }, []>(
          'SELECT 1 AS present FROM schema_migrations WHERE version = 8'
        )
        .get();
      if (completionTracking === null) {
        database.run(migrationEight);
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (8, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        );
      }
    })
    .immediate();
};
