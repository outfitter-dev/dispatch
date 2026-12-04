import type { Database } from 'bun:sqlite';

const tables = [
  'conversations',
  'native_keys',
  'aliases',
  'inbox_messages',
  'inbox_delivery_attempts',
] as const;

const originalProviders = "IN ('claude', 'codex')";
const acpProviders = "IN ('claude', 'codex', 'antigravity')";

const migrateTable = (database: Database, table: (typeof tables)[number]) => {
  const schema = database
    .query<{ sql: string }, [string]>(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?"
    )
    .get(table);
  if (schema === null) {
    // New databases create the inbox lazily with the expanded provider check.
    return;
  }
  const copy = `${table}_acp_migration`;
  const create = schema.sql
    .replace(`CREATE TABLE ${table} (`, `CREATE TABLE ${copy} (`)
    .replace(originalProviders, acpProviders);
  if (
    !create.startsWith(`CREATE TABLE ${copy} (`) ||
    !schema.sql.includes(originalProviders)
  ) {
    throw new Error(`Unexpected provider schema for ${table}`);
  }
  // Preserve rowids used by inventory cursors and restore explicit indexes and triggers.
  const auxiliary = database
    .query<{ sql: string }, [string]>(
      "SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL"
    )
    .all(table);
  database.run(create);
  const columns = database
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .map(({ name }) => `"${name.replaceAll('"', '""')}"`);
  const fields = ['rowid', ...columns].join(', ');
  database.run(
    `INSERT INTO ${copy} (${fields}) SELECT ${fields} FROM ${table}`
  );
  database.run(`DROP TABLE ${table}`);
  database.run(`ALTER TABLE ${copy} RENAME TO ${table}`);
  for (const object of auxiliary) {
    database.run(object.sql);
  }
};

const isMigrated = (database: Database) =>
  database.query('SELECT 1 FROM schema_migrations WHERE version = 7').get() !==
  null;

export const migrateAcpProvider = (database: Database) => {
  if (isMigrated(database)) {
    return;
  }
  database.run('PRAGMA foreign_keys = OFF');
  database.run('PRAGMA legacy_alter_table = ON');
  try {
    database
      .transaction(() => {
        if (isMigrated(database)) {
          return;
        }
        for (const table of tables) {
          migrateTable(database, table);
        }
        if (database.query('PRAGMA foreign_key_check').get() !== null) {
          throw new Error('ACP provider migration found invalid foreign keys');
        }
        database.run(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (7, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        );
      })
      .immediate();
  } finally {
    database.run('PRAGMA legacy_alter_table = OFF');
    database.run('PRAGMA foreign_keys = ON');
  }
};
