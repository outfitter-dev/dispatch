import type { Database } from 'bun:sqlite';

const createTable = (
  name: string,
  ifNotExists: boolean
) => `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (
  station_id TEXT NOT NULL REFERENCES stations(id),
  idempotency_key TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  generation INTEGER NOT NULL CHECK(generation > 0),
  intent TEXT NOT NULL,
  receipt TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'ready', 'closed')),
  PRIMARY KEY(station_id, idempotency_key),
  CHECK(state <> 'ready' OR receipt IS NOT NULL)
) STRICT`;

/** Closed attempts retain their key while an unused binding generation can be retried. */
export const migrateManagedLaunches = (database: Database): void => {
  const table = database
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_launches'"
    )
    .get();
  const rebuild =
    table !== null &&
    /UNIQUE\s*\(\s*conversation_id\s*,\s*generation\s*\)/i.test(table.sql);
  const foreignKeys =
    database.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()
      ?.foreign_keys ?? 0;
  if (rebuild && database.inTransaction) {
    throw new Error(
      'Launch schema upgrade requires an independent transaction'
    );
  }
  if (rebuild) {
    // SQLite requires this outside the rebuild transaction. The complete FK
    // check below runs before commit, and enforcement is restored on every path.
    database.run('PRAGMA foreign_keys = OFF');
  }
  try {
    database
      .transaction(() => {
        if (table === null) {
          database.run(createTable('managed_rex_launches', true));
        } else if (rebuild) {
          database.run(createTable('managed_rex_launches_replacement', false));
          database.run(`INSERT INTO managed_rex_launches_replacement
          SELECT station_id, idempotency_key, conversation_id, generation, intent, receipt, state
          FROM managed_rex_launches`);
          database.run('DROP TABLE managed_rex_launches');
          database.run(
            'ALTER TABLE managed_rex_launches_replacement RENAME TO managed_rex_launches'
          );
        }
        database.run(`CREATE UNIQUE INDEX IF NOT EXISTS managed_rex_launches_active_conversation
        ON managed_rex_launches(conversation_id) WHERE state <> 'closed'`);
        if (
          rebuild &&
          database.query('PRAGMA foreign_key_check').all().length > 0
        ) {
          throw new Error(
            'Launch schema upgrade would leave invalid references'
          );
        }
      })
      .immediate();
  } finally {
    if (rebuild) {
      database.run(`PRAGMA foreign_keys = ${foreignKeys}`);
    }
  }
};
