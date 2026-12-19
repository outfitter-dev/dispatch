import type { Database } from 'bun:sqlite';

/** Identity schema version that adds canonical session archive columns. */
export const ARCHIVE_MIGRATION_VERSION = 10;

const archiveColumns = [
  ['archived_at', 'archived_at TEXT'],
  ['archive_reason', 'archive_reason TEXT'],
  [
    'provider_archive_status',
    "provider_archive_status TEXT CHECK (provider_archive_status IS NULL OR provider_archive_status IN ('synced', 'pending', 'unsupported', 'failed'))",
  ],
  ['provider_archive_synced_at', 'provider_archive_synced_at TEXT'],
  ['provider_archive_error', 'provider_archive_error TEXT'],
] as const;

const isMigrated = (database: Database): boolean =>
  database
    .query('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(ARCHIVE_MIGRATION_VERSION) !== null;

/**
 * Adds archive state to `conversations` with `ALTER TABLE ... ADD COLUMN`, so
 * rowids used by `agent.list` snapshot cursors and every foreign key stay put.
 */
export const migrateConversationArchive = (database: Database): void => {
  if (isMigrated(database)) {
    return;
  }
  database
    .transaction(() => {
      if (isMigrated(database)) {
        return;
      }
      const existing = new Set(
        database
          .query<{ name: string }, []>('PRAGMA table_info(conversations)')
          .all()
          .map((column) => column.name)
      );
      for (const [name, definition] of archiveColumns) {
        if (!existing.has(name)) {
          database.run(`ALTER TABLE conversations ADD COLUMN ${definition}`);
        }
      }
      database.run(
        'CREATE INDEX IF NOT EXISTS conversations_archived_at ON conversations(archived_at, created_at, id)'
      );
      database.run(
        "CREATE INDEX IF NOT EXISTS conversations_provider_archive_pending ON conversations(provider_archive_status) WHERE provider_archive_status IN ('pending', 'failed')"
      );
      database.run(
        "INSERT INTO schema_migrations(version, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        [ARCHIVE_MIGRATION_VERSION]
      );
    })
    .immediate();
};
