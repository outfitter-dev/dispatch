import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { HostedSqlDatabase } from './sql.js';

const changeSchema = z.strictObject({
  action: z.enum(['enroll', 'claim', 'seal']),
  next: z.uuid(),
  prior: z.uuid().nullable(),
  scope: z.string().min(1).max(256),
});
type Change = z.infer<typeof changeSchema>;
type Exchange = (change: Change) => void | Promise<void>;
const unavailable = () => new Error('continuity_unavailable');

/** This database must be outside the data ledger's restore set. Its active
 * marker exists only here and in the live writer, never in a data backup. */
export const openContinuityWitness = (db: HostedSqlDatabase) => {
  const exchange = (input: Change) => {
    const change = changeSchema.parse(input);
    db.transaction(() => {
      if (change.action === 'enroll') {
        if (change.prior !== null) {
          throw unavailable();
        }
        db.run(`CREATE TABLE IF NOT EXISTS hosted_witness (
          scope TEXT PRIMARY KEY, marker TEXT NOT NULL,
          phase TEXT NOT NULL CHECK(phase IN ('active','sealed'))
        ) STRICT`);
        db.run(
          "INSERT INTO hosted_witness(scope,marker,phase) VALUES(?,?,'sealed')",
          [change.scope, change.next]
        );
        return;
      }
      const current = db
        .query<{ marker: string; phase: string }>(
          'SELECT marker,phase FROM hosted_witness WHERE scope=?'
        )
        .get(change.scope);
      const claim = change.action === 'claim';
      if (
        !current ||
        current.marker !== change.prior ||
        current.phase !== (claim ? 'sealed' : 'active') ||
        change.next === change.prior
      ) {
        throw unavailable();
      }
      db.run('UPDATE hosted_witness SET marker=?,phase=? WHERE scope=?', [
        change.next,
        claim ? 'active' : 'sealed',
        change.scope,
      ]);
    }).immediate();
  };
  return { exchange };
};

const hasTable = (db: HostedSqlDatabase) =>
  Boolean(
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosted_continuity'"
      )
      .get()
  );

/** Acquire before any serving, migration or recovery. Seal local state last,
 * then release the independent witness. An ambiguous transition fails closed. */
export const createContinuityGate = (
  db: HostedSqlDatabase,
  scope: string,
  exchange: Exchange
) => {
  // Pin the layout that was actually sealed. A missing table must not be
  // silently recreated by a normal constructor after an incomplete restore.
  const layout = () =>
    createHash('sha256')
      .update(
        JSON.stringify(
          db
            .query(
              "SELECT name,sql FROM sqlite_master WHERE type='table' AND (name GLOB 'hosted_*' OR name GLOB 'staging_*') ORDER BY name"
            )
            .all()
        )
      )
      .digest('hex');
  const marker = (checkLayout = false) => {
    const row = db
      .query<{ marker: string; format: number; layout: string }>(
        'SELECT marker,format,layout FROM hosted_continuity WHERE scope=?'
      )
      .get(scope);
    if (row?.format !== 1 || (checkLayout && row.layout !== layout())) {
      throw unavailable();
    }
    return z.uuid().parse(row.marker);
  };
  const enroll = async () => {
    try {
      if (
        hasTable(db) &&
        db.query('SELECT 1 FROM hosted_continuity WHERE scope=?').get(scope)
      ) {
        throw unavailable();
      }
      const next = randomUUID();
      await exchange({ action: 'enroll', next, prior: null, scope });
      db.transaction(() => {
        db.run(`CREATE TABLE IF NOT EXISTS hosted_continuity (
          scope TEXT PRIMARY KEY, marker TEXT NOT NULL, format INTEGER NOT NULL, layout TEXT NOT NULL
        ) STRICT`);
        db.run(
          'INSERT INTO hosted_continuity(scope,marker,format,layout) VALUES(?,?,1,?)',
          [scope, next, layout()]
        );
      }).immediate();
    } catch {
      throw unavailable();
    }
  };
  const begin = async () => {
    try {
      const prior = marker(true);
      const active = randomUUID();
      await exchange({ action: 'claim', next: active, prior, scope });
      if (marker() !== prior) {
        throw unavailable();
      }
      return async () => {
        try {
          const next = randomUUID();
          db.transaction(() => {
            if (marker() !== prior) {
              throw unavailable();
            }
            db.run(
              'UPDATE hosted_continuity SET marker=?,layout=? WHERE scope=?',
              [next, layout(), scope]
            );
          }).immediate();
          await exchange({ action: 'seal', next, prior: active, scope });
        } catch {
          throw unavailable();
        }
      };
    } catch {
      throw unavailable();
    }
  };
  // A bounded MCP wait may depend on another request on this object.
  // Share a claim across overlapping calls, sealing only after the last one.
  let opening: ReturnType<typeof begin> | undefined;
  let closing = Promise.resolve();
  let pending = 0;
  const run = async <T>(work: () => T | Promise<T>): Promise<T> => {
    // A prior work promise can settle while this caller is yielding.
    let previous: Promise<void>;
    do {
      previous = closing;
      await previous;
    } while (previous !== closing);
    opening ??= begin();
    pending += 1;
    let finish: Awaited<ReturnType<typeof begin>> | undefined;
    try {
      finish = await opening;
      return await work();
    } finally {
      pending -= 1;
      if (pending === 0) {
        opening = undefined;
        if (finish) {
          closing = finish();
          await closing;
        }
      }
    }
  };
  return { begin, enroll, run };
};
