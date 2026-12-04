import type { Database } from 'bun:sqlite';

const migrationThree = `
CREATE TABLE inbox_messages (
  id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL REFERENCES stations(id),
  sender_actor_id TEXT NOT NULL REFERENCES conversations(id),
  recipient_actor_id TEXT NOT NULL REFERENCES conversations(id),
  recipient_provider TEXT NOT NULL CHECK(recipient_provider IN ('claude', 'codex', 'antigravity')),
  recipient_profile_key TEXT NOT NULL,
  recipient_native_conversation_id TEXT NOT NULL,
  recipient_binding_generation INTEGER CHECK(recipient_binding_generation > 0),
  recipient_authority TEXT CHECK(recipient_authority IN ('observe', 'manage')),
  body TEXT NOT NULL,
  reply_to_message_id TEXT REFERENCES inbox_messages(id),
  activation TEXT NOT NULL CHECK(activation IN ('inbox_only', 'request_delivery')),
  admission_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(admission_scope, idempotency_key)
) STRICT;

CREATE INDEX inbox_messages_recipient
  ON inbox_messages(recipient_actor_id, created_at, id);

CREATE TABLE inbox_message_facts (
  id INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES inbox_messages(id),
  fact_type TEXT NOT NULL CHECK(fact_type IN ('read', 'reply', 'ack')),
  actor_id TEXT NOT NULL REFERENCES conversations(id),
  provenance_kind TEXT NOT NULL CHECK(
    provenance_kind IN ('operator', 'native_tool', 'provider_evidence')
  ),
  provenance_reference TEXT NOT NULL,
  related_message_id TEXT REFERENCES inbox_messages(id),
  recorded_at TEXT NOT NULL,
  CHECK(
    (fact_type = 'reply' AND related_message_id IS NOT NULL) OR
    (fact_type <> 'reply' AND related_message_id IS NULL)
  )
) STRICT;

CREATE TABLE inbox_delivery_attempts (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES inbox_messages(id),
  attempt_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  target_actor_id TEXT NOT NULL REFERENCES conversations(id),
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity')),
  profile_key TEXT NOT NULL,
  target_native_conversation_id TEXT NOT NULL,
  binding_generation INTEGER NOT NULL CHECK(binding_generation > 0),
  status TEXT NOT NULL CHECK(
    status IN ('reserved', 'submitting', 'accepted_pending', 'rejected', 'unknown')
  ),
  reserved_at TEXT NOT NULL,
  submission_started_at TEXT,
  accepted_receipt_id TEXT,
  accepted_native_message_id TEXT,
  terminal_provenance_kind TEXT CHECK(
    terminal_provenance_kind IN ('operator', 'native_tool', 'provider_evidence')
  ),
  terminal_provenance_reference TEXT,
  unknown_reason TEXT CHECK(
    unknown_reason IN (
      'timeout', 'connection_lost', 'process_interrupted',
      'provider_result_unavailable'
    )
  ),
  UNIQUE(attempt_scope, idempotency_key),
  CHECK(
    (terminal_provenance_kind IS NULL) =
    (terminal_provenance_reference IS NULL)
  )
) STRICT;

CREATE INDEX inbox_delivery_attempts_message
  ON inbox_delivery_attempts(message_id, reserved_at, id);

CREATE TABLE inbox_attempt_reconciliations (
  id INTEGER PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES inbox_delivery_attempts(id),
  result TEXT NOT NULL CHECK(result IN ('consumed', 'not_consumed', 'unknown')),
  provenance_kind TEXT NOT NULL CHECK(
    provenance_kind IN ('operator', 'native_tool', 'provider_evidence')
  ),
  provenance_reference TEXT NOT NULL,
  recorded_at TEXT NOT NULL
) STRICT;

CREATE INDEX inbox_attempt_reconciliations_attempt
  ON inbox_attempt_reconciliations(attempt_id, id);

CREATE TABLE inbox_retry_dispositions (
  attempt_id TEXT PRIMARY KEY REFERENCES inbox_delivery_attempts(id),
  provenance_kind TEXT NOT NULL CHECK(provenance_kind = 'operator'),
  provenance_reference TEXT NOT NULL,
  recorded_at TEXT NOT NULL
) STRICT;
`;

const migrationSix = `
CREATE TABLE inbox_delivery_claims (
  attempt_id TEXT PRIMARY KEY REFERENCES inbox_delivery_attempts(id),
  kind TEXT NOT NULL CHECK(kind IN ('actual_dispatch', 'legacy_unresolved')),
  recorded_at TEXT NOT NULL
) STRICT;

INSERT INTO inbox_delivery_claims(attempt_id, kind, recorded_at)
SELECT id, 'legacy_unresolved', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM inbox_delivery_attempts
WHERE status = 'submitting'
  AND provider = 'claude'
  AND attempt_scope = 'claude-native-channel';

CREATE TRIGGER inbox_delivery_claims_no_update
BEFORE UPDATE ON inbox_delivery_claims
BEGIN
  SELECT RAISE(ABORT, 'delivery claims are immutable');
END;

CREATE TRIGGER inbox_delivery_claims_no_delete
BEFORE DELETE ON inbox_delivery_claims
BEGIN
  SELECT RAISE(ABORT, 'delivery claims are immutable');
END;
`;

export const migrateInboxDatabase = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT
  `);
  database
    .transaction(() => {
      const present = database
        .query<{ present: number }, []>(
          'SELECT 1 AS present FROM schema_migrations WHERE version = 3'
        )
        .get();
      if (present === null) {
        database.run(migrationThree);
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        );
      }
      const claimsPresent = database
        .query<{ present: number }, []>(
          'SELECT 1 AS present FROM schema_migrations WHERE version = 6'
        )
        .get();
      if (claimsPresent === null) {
        database.run(migrationSix);
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        );
      }
    })
    .immediate();
};
