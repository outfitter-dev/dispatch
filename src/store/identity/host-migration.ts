import type { Database } from 'bun:sqlite';

const HOST_MIGRATION_VERSION = 9;

const LEGACY_STATION_CHECK = "substr(id, 1, 3) = 'st_'";
const HOST_COMPATIBLE_CHECK = "substr(id, 1, 3) IN ('ho_', 'st_')";

const isMigrated = (database: Database): boolean =>
  database
    .query('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(HOST_MIGRATION_VERSION) !== null;

const tableExists = (database: Database, name: string): boolean =>
  database
    .query<{ present: number }, [string]>(
      "SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?"
    )
    .get(name) !== null;

const rebuildHostsCheckConstraint = (database: Database): void => {
  const schema = database
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'hosts'"
    )
    .get();
  if (schema === null || !schema.sql.includes(LEGACY_STATION_CHECK)) {
    return;
  }
  const createCopy = schema.sql
    .replace(
      /^CREATE TABLE ["']?hosts["']?\s*\(/,
      'CREATE TABLE hosts_migration ('
    )
    .replace(LEGACY_STATION_CHECK, HOST_COMPATIBLE_CHECK);
  if (
    !createCopy.startsWith('CREATE TABLE hosts_migration (') ||
    !createCopy.includes(HOST_COMPATIBLE_CHECK)
  ) {
    throw new Error('Unexpected hosts schema during station-to-host migration');
  }
  const auxiliary = database
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE tbl_name = 'hosts' AND type IN ('index', 'trigger') AND sql IS NOT NULL"
    )
    .all();
  database.run(createCopy);
  database.run(
    'INSERT INTO hosts_migration (id, name, name_norm, created_at) SELECT id, name, name_norm, created_at FROM hosts'
  );
  database.run('DROP TABLE hosts');
  database.run('ALTER TABLE hosts_migration RENAME TO hosts');
  for (const object of auxiliary) {
    database.run(object.sql);
  }
};

const renameStationIdColumns = (database: Database): void => {
  const tables = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .all();
  for (const { name } of tables) {
    const escapedTable = `"${name.replaceAll('"', '""')}"`;
    const columns = database
      .query<{ name: string }, []>(`PRAGMA table_info(${escapedTable})`)
      .all();
    const hasStationId = columns.some((column) => column.name === 'station_id');
    const hasHostId = columns.some((column) => column.name === 'host_id');
    if (hasStationId && !hasHostId) {
      database.run(
        `ALTER TABLE ${escapedTable} RENAME COLUMN station_id TO host_id`
      );
    }
  }
};

/**
 * Migration 9 (DIS-160): losslessly migrates legacy `stations` tables and
 * `station_id` columns to `hosts` and `host_id`, keeping legacy `st_` host
 * identities readable alongside new `ho_` host identities.
 */
export const migrateStationToHost = (database: Database): void => {
  if (isMigrated(database)) {
    return;
  }
  database.run('PRAGMA foreign_keys = OFF');
  database.run('PRAGMA legacy_alter_table = OFF');
  try {
    database
      .transaction(() => {
        if (isMigrated(database)) {
          return;
        }
        if (
          tableExists(database, 'stations') &&
          !tableExists(database, 'hosts')
        ) {
          database.run('ALTER TABLE stations RENAME TO hosts');
        }
        renameStationIdColumns(database);
        if (tableExists(database, 'hosts')) {
          database.run('PRAGMA legacy_alter_table = ON');
          try {
            rebuildHostsCheckConstraint(database);
          } finally {
            database.run('PRAGMA legacy_alter_table = OFF');
          }
        }
        if (database.query('PRAGMA foreign_key_check').get() !== null) {
          throw new Error(
            'Station-to-host migration found invalid foreign keys'
          );
        }
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
          [HOST_MIGRATION_VERSION]
        );
      })
      .immediate();
  } finally {
    database.run('PRAGMA legacy_alter_table = OFF');
    database.run('PRAGMA foreign_keys = ON');
  }
};
