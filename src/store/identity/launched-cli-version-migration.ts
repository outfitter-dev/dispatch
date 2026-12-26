import type { Database } from 'bun:sqlite';

/** Identity schema version that records the CLI version of a launch. */
export const LAUNCHED_CLI_VERSION_MIGRATION_VERSION = 12;

const isMigrated = (database: Database): boolean =>
  database
    .query('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(LAUNCHED_CLI_VERSION_MIGRATION_VERSION) !== null;

/** Adds the provider CLI version that Dispatch read when it launched a session. */
export const migrateLaunchedCliVersion = (database: Database): void => {
  if (isMigrated(database)) {
    return;
  }
  database
    .transaction(() => {
      if (isMigrated(database)) {
        return;
      }
      const columns = database
        .query<{ name: string }, []>('PRAGMA table_info(runtime_bindings)')
        .all();
      if (!columns.some((column) => column.name === 'launched_cli_version')) {
        database.run(
          'ALTER TABLE runtime_bindings ADD COLUMN launched_cli_version TEXT'
        );
      }
      database.run(
        "INSERT INTO schema_migrations(version, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        [LAUNCHED_CLI_VERSION_MIGRATION_VERSION]
      );
    })
    .immediate();
};
