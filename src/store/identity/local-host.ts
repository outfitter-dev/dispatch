import type { Database } from 'bun:sqlite';

/**
 * Environment read for the host this Dispatch process runs on: the keys
 * `DISPATCH_HOST_ID`, `DISPATCH_STATION_ID` (the legacy alias),
 * `DISPATCH_HOST_NAME` and `DISPATCH_STATION_NAME`.
 */
export type LocalHostEnv = Readonly<Record<string, string | undefined>>;

/**
 * Resolves the host this process runs on. An explicit or configured host id
 * (or legacy station id) wins, then a configured host name, then the only registered host. Returns
 * null when none of these identify exactly one known host.
 */
export const resolveLocalHostId = (
  database: Database,
  env: LocalHostEnv,
  explicitHostId?: string
): string | null => {
  const configuredId =
    explicitHostId?.trim() ||
    env.DISPATCH_HOST_ID?.trim() ||
    env.DISPATCH_STATION_ID?.trim();
  if (configuredId !== undefined && configuredId.length > 0) {
    const row = database
      .query<{ id: string }, [string]>(
        'SELECT id FROM hosts WHERE id = ? LIMIT 1'
      )
      .get(configuredId);
    return row?.id ?? null;
  }
  const configuredName =
    env.DISPATCH_HOST_NAME?.trim() || env.DISPATCH_STATION_NAME?.trim();
  if (configuredName !== undefined && configuredName.length > 0) {
    const row = database
      .query<{ id: string }, [string]>(
        'SELECT id FROM hosts WHERE name_norm = ? LIMIT 1'
      )
      .get(configuredName.toLocaleLowerCase('en-US'));
    return row?.id ?? null;
  }
  const rows = database
    .query<{ id: string }, []>('SELECT id FROM hosts LIMIT 2')
    .all();
  return rows.length === 1 ? (rows[0]?.id ?? null) : null;
};
