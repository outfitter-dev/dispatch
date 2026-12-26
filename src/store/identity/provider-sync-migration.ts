import type { Database } from 'bun:sqlite';

/** Identity schema version that adds provider archive sync leases. */
export const PROVIDER_SYNC_MIGRATION_VERSION = 11;

const isMigrated = (database: Database): boolean =>
  database
    .query('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(PROVIDER_SYNC_MIGRATION_VERSION) !== null;

/**
 * Adds one row per conversation that was ever synced with its provider: what
 * the provider was last asked to show, and which call is working on it.
 */
export const migrateProviderSync = (database: Database): void => {
  if (isMigrated(database)) {
    return;
  }
  database
    .transaction(() => {
      if (isMigrated(database)) {
        return;
      }
      database.run(`
        CREATE TABLE provider_archive_syncs (
          conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
          desired_action TEXT NOT NULL CHECK (desired_action IN ('archive', 'unarchive')),
          force INTEGER NOT NULL CHECK (force IN (0, 1)),
          holder TEXT,
          lease_expires_at TEXT,
          CHECK ((holder IS NULL) = (lease_expires_at IS NULL))
        ) STRICT
      `);
      database.run(
        "INSERT INTO schema_migrations(version, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        [PROVIDER_SYNC_MIGRATION_VERSION]
      );
    })
    .immediate();
};
