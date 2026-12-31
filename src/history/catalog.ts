import type { Database } from 'bun:sqlite';

import type { HistorySource } from './sources.js';
import type { WindowState } from './windows.js';

export interface Identity {
  device: string;
  inode: string;
  mtime: string;
  modifiedAt: string;
  size: number;
}

export interface SourceRow extends HistorySource, Identity, WindowState {
  id: number;
  revision: number;
  nativeId: string | null;
  agentId: string | null;
  indexedAt: string;
  fingerprint: string;
  gaps: number;
  pending: number;
  cleared: number;
  itemCount: number;
  clipped: number;
}

export const initializeHistory = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS history_sources (
      id INTEGER PRIMARY KEY,
      host_id TEXT NOT NULL REFERENCES hosts(id), provider TEXT NOT NULL,
      path TEXT NOT NULL, native_id TEXT,
      device TEXT NOT NULL, inode TEXT NOT NULL, mtime TEXT NOT NULL,
      modified_at TEXT NOT NULL, indexed_at TEXT NOT NULL, size INTEGER NOT NULL,
      fingerprint TEXT NOT NULL, offset INTEGER NOT NULL, tail_start INTEGER NOT NULL,
      partial_line INTEGER, gaps INTEGER NOT NULL, pending INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1, cleared INTEGER NOT NULL DEFAULT 0,
      UNIQUE(host_id,provider,path)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS history_items (
      source_id INTEGER NOT NULL REFERENCES history_sources(id),
      offset INTEGER NOT NULL, ordinal INTEGER NOT NULL, timestamp TEXT,
      kind TEXT NOT NULL, text TEXT NOT NULL, tool TEXT, file_path TEXT,
      truncated INTEGER NOT NULL, cost INTEGER NOT NULL,
      PRIMARY KEY(source_id,offset,ordinal)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS history_sources_file_identity
      ON history_sources(host_id,provider,device,inode);
    CREATE TABLE IF NOT EXISTS history_scans (
      host_id TEXT NOT NULL REFERENCES hosts(id), provider TEXT NOT NULL,
      incomplete INTEGER NOT NULL, directories TEXT NOT NULL, PRIMARY KEY(host_id,provider)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS history_cleanups (
      source_id INTEGER NOT NULL REFERENCES history_sources(id),
      recorded_at TEXT NOT NULL, reason TEXT NOT NULL, revision INTEGER NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, mtime TEXT NOT NULL, size INTEGER NOT NULL,
      removed INTEGER NOT NULL, PRIMARY KEY(source_id,revision)
    ) STRICT;
  `);
};

export const hasHistory = (db: Database): boolean =>
  db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_sources'"
    )
    .get() !== null;

// Discovery is never enrollment. Only an already registered exact native key
// can associate derived content with an existing Dispatch conversation.
export const sourcesFor = (
  db: Database,
  hostId: string,
  sourceId?: number,
  path?: string
): SourceRow[] =>
  db
    .query<SourceRow, [string, number | null, string | null]>(`
 SELECT s.id,s.provider,s.path,s.native_id AS nativeId,k.conversation_id AS agentId,
        s.device,s.inode,s.mtime,s.modified_at AS modifiedAt,s.indexed_at AS indexedAt,
        s.fingerprint,s.size,s.offset,s.tail_start AS tailStart,s.partial_line AS partialLine,
        s.gaps,s.pending,s.revision,s.cleared,
        (SELECT COUNT(*) FROM history_items WHERE source_id=s.id) AS itemCount,
        EXISTS(SELECT 1 FROM history_items WHERE source_id=s.id AND truncated=1) AS clipped
 FROM history_sources s LEFT JOIN native_keys k ON k.host_id=s.host_id
    AND k.provider=s.provider AND k.profile_key='default' AND k.native_conversation_id=s.native_id
 WHERE s.host_id=?1 AND (s.id=?2 OR s.path=?3
   OR (?2 IS NULL AND ?3 IS NULL AND s.cleared=0))
 ORDER BY s.modified_at DESC,s.id DESC`)
    .all(hostId, sourceId ?? null, path ?? null);

export const markPartial = (
  db: Database,
  hostId: string,
  provider: string
): void => {
  db.run(
    'UPDATE history_scans SET incomplete=1 WHERE host_id=? AND provider=?',
    [hostId, provider]
  );
};

export const incomplete = (source: SourceRow): boolean =>
  source.cleared === 1 ||
  source.pending === 1 ||
  source.gaps > 0 ||
  source.clipped === 1 ||
  source.offset < source.tailStart;

export const clearDerived = (
  db: Database,
  row: SourceRow,
  reason: 'confirmed' | 'replaced'
): number => {
  if (row.cleared) {
    return 0;
  }
  const removed = db.run('DELETE FROM history_items WHERE source_id=?', [
    row.id,
  ]).changes;
  db.run(
    `INSERT INTO history_cleanups(source_id,recorded_at,reason,revision,device,inode,mtime,size,removed)
   VALUES(?,?,?,?,?,?,?,?,?)`,
    [
      row.id,
      new Date().toISOString(),
      reason,
      row.revision,
      row.device,
      row.inode,
      row.mtime,
      row.size,
      removed,
    ]
  );
  db.run(
    `UPDATE history_sources SET cleared=1,offset=0,tail_start=size,partial_line=NULL,
    gaps=0,pending=0,revision=revision+1 WHERE id=?`,
    [row.id]
  );
  return removed;
};

// These limits bound derived content separately from durable cleanup receipts.
// Abort the entire page including its cursor update on overflow.
export const capacityExceeded = (db: Database): boolean => {
  const totals = db
    .query<{ rows: number; bytes: number; files: number }, []>(`
   SELECT COUNT(*) AS rows,COALESCE(SUM(cost),0) AS bytes,
     (SELECT COUNT(*) FROM history_sources WHERE cleared=0) AS files FROM history_items`)
    .get();
  return (
    totals === null ||
    totals.files > 2048 ||
    totals.rows > 100_000 ||
    totals.bytes > 64 * 1024 * 1024
  );
};
