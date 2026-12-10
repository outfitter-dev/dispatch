type Binding = string | number | null;

// Bun uses this exact conditional type for positional and single-value bindings.
// oxlint-disable-next-line typescript/no-explicit-any
type Positional<Args> = Args extends any[] ? Args : [Args];

interface HostedStatement<Row, Args extends Binding[]> {
  all(...bindings: Args): Row[];
  get(...bindings: Args): Row | null;
  run(...bindings: Args): void;
}

/** Synchronous subset used by the hosted ledgers on Bun and on a SQLite-backed Durable Object. */
export interface HostedSqlDatabase {
  query<Row = unknown, Args extends Binding | Binding[] = Binding[]>(
    sql: string
  ): HostedStatement<Row, Positional<Args>>;
  run(sql: string, ...args: [] | [Binding[]]): void;
  transaction<Args extends unknown[], Result>(
    work: (...args: Args) => Result
  ): {
    immediate(...args: Args): Result;
  };
}

interface ObjectStorage {
  sql: {
    exec(
      sql: string,
      ...bindings: Binding[]
    ): Iterable<Record<string, unknown>>;
  };
  transactionSync<Result>(work: () => Result): Result;
}

export const durableObjectDatabase = (
  storage: ObjectStorage
): HostedSqlDatabase => ({
  query<Row, Args extends Binding | Binding[]>(
    sql: string
  ): HostedStatement<Row, Positional<Args>> {
    const rows = (...bindings: Positional<Args>) =>
      storage.sql.exec(sql, ...bindings);
    return {
      all: (...bindings) => [...rows(...bindings)] as Row[],
      get(...bindings) {
        for (const row of rows(...bindings)) {
          return row as Row;
        }
        return null;
      },
      run(...bindings) {
        storage.sql.exec(sql, ...bindings);
      },
    };
  },
  run(sql, bindings = []) {
    storage.sql.exec(sql, ...bindings);
  },
  transaction(work) {
    return {
      immediate: (...args) => storage.transactionSync(() => work(...args)),
    };
  },
});
