import type { Database } from 'bun:sqlite';
import { ConflictError } from '@ontrails/core';

import { capacityExceeded, clearDerived } from './catalog.js';
import type { SourceRow } from './catalog.js';
import type { Page } from './page.js';
import type { HistorySource } from './sources.js';

const full = new Error('History index capacity reached');

const writeItems = (db: Database, id: number, page: Page): void => {
  const insert = db.prepare(`INSERT OR REPLACE INTO history_items
     (source_id,offset,ordinal,timestamp,kind,text,tool,file_path,truncated,cost) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  try {
    for (const item of page.items) {
      const {
        offset,
        ordinal,
        timestamp,
        kind,
        text,
        tool,
        filePath,
        truncated,
      } = item;
      const cost =
        128 +
        Buffer.byteLength(text) +
        Buffer.byteLength(tool ?? '') +
        Buffer.byteLength(filePath ?? '');
      insert.run(
        id,
        offset,
        ordinal,
        timestamp,
        kind,
        text,
        tool,
        filePath,
        Number(truncated),
        cost
      );
    }
  } finally {
    insert.finalize();
  }
};

export const persistPage = (
  db: Database,
  hostId: string,
  source: HistorySource,
  prior: SourceRow | undefined,
  page: Page
): { id: number; removed: number } | null => {
  try {
    return db
      .transaction(() => {
        const key = [hostId, source.provider, source.path];
        const current = db
          .query<{ revision: number }, string[]>(
            'SELECT revision FROM history_sources WHERE host_id=? AND provider=? AND path=?'
          )
          .get(...key);
        if (current?.revision !== prior?.revision) {
          throw new ConflictError('History changed. Retry this page.');
        }
        let removed = 0;
        if (prior && page.reset) {
          removed = clearDerived(db, prior, 'replaced');
        } else if (
          prior &&
          prior.partialLine !== null &&
          page.size > prior.size
        ) {
          // The final record might have been an incomplete JSON prefix.
          db.run('DELETE FROM history_items WHERE source_id=? AND offset=?', [
            prior.id,
            prior.partialLine,
          ]);
        }
        const row = db
          .query<{ id: number }, (string | number | null)[]>(`
       INSERT INTO history_sources(host_id,provider,path,native_id,device,inode,mtime,modified_at,
          indexed_at,size,fingerprint,offset,tail_start,partial_line,gaps,pending)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(host_id,provider,path) DO UPDATE SET
         native_id=excluded.native_id,device=excluded.device,inode=excluded.inode,mtime=excluded.mtime,
         modified_at=excluded.modified_at,indexed_at=excluded.indexed_at,size=excluded.size,
         fingerprint=excluded.fingerprint,offset=excluded.offset,tail_start=excluded.tail_start,
         partial_line=excluded.partial_line,gaps=excluded.gaps,pending=excluded.pending,
         revision=revision+1,cleared=0
       RETURNING id`)
          .get(
            ...key,
            page.nativeId,
            page.device,
            page.inode,
            page.mtime,
            page.modifiedAt,
            new Date().toISOString(),
            page.size,
            page.fingerprint,
            page.offset,
            page.tailStart,
            page.partialLine,
            page.gaps,
            Number(page.pending)
          );
        if (!row) {
          throw new Error('Could not store history source');
        }
        writeItems(db, row.id, page);
        if (capacityExceeded(db)) {
          throw full;
        }
        return { id: row.id, removed };
      })
      .immediate();
  } catch (error) {
    if (error === full) {
      return null;
    }
    throw error;
  }
};
