import type { Database } from 'bun:sqlite';
import { closeSync, fstatSync, lstatSync } from 'node:fs';
import { basename, join, parse, relative, sep } from 'node:path';

import { sourcesFor } from './catalog.js';
import type { SourceRow } from './catalog.js';
import { fileInfo, unchanged } from './page.js';
import { openHistorySource } from './sources.js';
import type { HistoryEnv, HistorySource } from './sources.js';

// Missing through a symlink or an unreadable parent does not establish a move.
const safelyMissing = (path: string): boolean => {
  const { root } = parse(path);
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return false;
      }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }
  return false;
};

/** A provider archive move changes a recovery pointer, never its retained data. */
export const relocateSource = (
  db: Database,
  hostId: string,
  env: HistoryEnv,
  source: HistorySource
): { row: SourceRow; oldPath: string } | null => {
  if (source.provider !== 'codex') {
    return null;
  }
  const current = fileInfo(source.path);
  if (!current) {
    return null;
  }
  const matches = db
    .query<{ id: number; path: string }, string[]>(`
    SELECT id,path FROM history_sources WHERE host_id=? AND provider=?
      AND device=? AND inode=? AND path<>? LIMIT 2
  `)
    .all(hostId, source.provider, current.device, current.inode, source.path);
  if (matches.length !== 1) {
    return null;
  }
  const [match] = matches;
  if (
    !match ||
    basename(match.path) !== basename(source.path) ||
    !safelyMissing(match.path)
  ) {
    return null;
  }
  const prior = sourcesFor(db, hostId, match.id).find(
    (row) => row.id === match.id
  );
  if (!prior || !unchanged(prior, current)) {
    return null;
  }
  const fd = openHistorySource(env, source);
  try {
    return db
      .transaction(() => {
        const opened = fstatSync(fd, { bigint: true });
        if (
          String(opened.dev) !== prior.device ||
          String(opened.ino) !== prior.inode ||
          String(opened.mtimeNs) !== prior.mtime ||
          Number(opened.size) !== prior.size ||
          !unchanged(prior, fileInfo(source.path)) ||
          !safelyMissing(prior.path)
        ) {
          return null;
        }
        const changed = db.run(
          `UPDATE history_sources SET path=?,revision=revision+1
        WHERE id=? AND revision=? AND path=? AND NOT EXISTS(
          SELECT 1 FROM history_sources WHERE host_id=? AND provider=? AND path=?)`,
          [
            source.path,
            prior.id,
            prior.revision,
            prior.path,
            hostId,
            source.provider,
            source.path,
          ]
        );
        return changed.changes === 1
          ? {
              oldPath: prior.path,
              row: {
                ...prior,
                path: source.path,
                revision: prior.revision + 1,
              },
            }
          : null;
      })
      .immediate();
  } finally {
    closeSync(fd);
  }
};
