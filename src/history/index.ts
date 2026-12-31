import type { Database } from 'bun:sqlite';
import { isAbsolute, sep } from 'node:path';
import { NotFoundError, ValidationError } from '@ontrails/core';

import {
  clearDerived,
  incomplete,
  initializeHistory,
  markPartial,
  sourcesFor,
} from './catalog.js';
import type { SourceRow } from './catalog.js';
import type { IndexInput, IndexOutput } from './contract.js';
import { fileInfo, readPage, unchanged } from './page.js';
import type { Page } from './page.js';
import { persistPage } from './persist.js';
import { relocateSource } from './relocation.js';
import { discoverHistory, physicalPath } from './sources.js';
import type { HistoryEnv, HistorySource, HistoryProvider } from './sources.js';

interface Candidate {
  source: HistorySource;
  previous?: SourceRow;
  priority: number;
  time: number;
}
const candidate = (source: HistorySource, previous?: SourceRow): Candidate => {
  const info = fileInfo(source.path);
  let priority = 0;
  if (previous && !previous.cleared) {
    priority = 1;
    if (unchanged(previous, info)) {
      priority = previous.offset < previous.tailStart ? 2 : 3;
    }
  }
  return {
    previous,
    priority,
    source,
    time: Date.parse(info?.modifiedAt ?? '') || 0,
  };
};

const validate = (input: IndexInput) => {
  if (input.clear && !(input.confirm && input.sourceId)) {
    throw new ValidationError(
      'Clear requires one source ID and explicit confirmation'
    );
  }
  if (input.confirm && !input.clear) {
    throw new ValidationError('Confirmation applies only to clear');
  }
  if (input.sourceId && (input.provider || input.path)) {
    throw new ValidationError('Choose either a source ID or a provider');
  }
  if (
    input.path &&
    !(
      input.provider &&
      isAbsolute(input.path) &&
      !input.path.split(sep).includes('..')
    )
  ) {
    throw new ValidationError(
      'Choose a provider and an absolute transcript path without traversal'
    );
  }
};

const refresh = (
  db: Database,
  hostId: string,
  env: HistoryEnv,
  entry: Candidate,
  output: IndexOutput,
  explicit: boolean
): boolean => {
  const { source, previous } = entry;
  if (entry.priority === 3 && previous) {
    output.sourceIds.push(previous.id);
    output.partial ||= incomplete(previous);
    return true;
  }
  let page: Page;
  try {
    page = readPage(env, source, previous);
  } catch {
    if (explicit) {
      throw new ValidationError(
        'Select a readable regular JSONL transcript within the configured provider profile'
      );
    }
    output.unavailable += 1;
    return false;
  }
  output.bytesRead += page.bytesRead;
  const stored = persistPage(db, hostId, source, previous, page);
  if (stored === null) {
    output.saturated = true;
    return false;
  }
  output.sourceIds.push(stored.id);
  output.removed += stored.removed;
  output.partial ||=
    page.offset < page.tailStart ||
    page.pending ||
    page.gaps > 0 ||
    page.items.some((item) => item.truncated) ||
    (!page.reset && previous?.clipped === 1);
  return true;
};

const discover = (
  db: Database,
  hostId: string,
  env: HistoryEnv,
  known: SourceRow[],
  provider: HistoryProvider,
  output: IndexOutput
) => {
  const directories: Record<string, string | null> = {};
  const result = discoverHistory(env, provider, directories);
  const previous = new Map(
    known.filter((s) => s.provider === provider).map((s) => [s.path, s])
  );
  const pending: Candidate[] = [];
  for (const source of result.sources) {
    let prior = previous.get(source.path);
    if (!prior) {
      const moved = relocateSource(db, hostId, env, source);
      if (moved) {
        previous.delete(moved.oldPath);
        prior = moved.row;
      }
    }
    // Explicit cleanup must stay effective across ordinary discovery passes.
    if (
      prior?.cleared === 1 ||
      (!prior &&
        db
          .query(
            'SELECT 1 FROM history_sources WHERE host_id=? AND provider=? AND path=? AND cleared=1'
          )
          .get(hostId, provider, source.path))
    ) {
      result.incomplete = true;
      continue;
    }
    const entry = candidate(source, prior);
    previous.delete(source.path);
    if (entry.priority === 3 && entry.previous) {
      output.partial ||= incomplete(entry.previous);
    } else {
      pending.push(entry);
    }
  }
  // A missing source is stale. Preserve it until the operator acts.
  output.partial ||= previous.size > 0;
  pending.sort((a, b) => a.priority - b.priority || b.time - a.time);
  const batch = pending.slice(0, 4);
  let limited = result.incomplete || pending.length > batch.length;
  for (const entry of batch) {
    if (!refresh(db, hostId, env, entry, output, false)) {
      limited = true;
    }
  }
  output.partial ||= limited;
  db.run(
    `INSERT INTO history_scans(host_id,provider,incomplete,directories) VALUES(?,?,?,?)
   ON CONFLICT(host_id,provider) DO UPDATE SET incomplete=excluded.incomplete,directories=excluded.directories`,
    [hostId, provider, Number(limited), JSON.stringify(directories)]
  );
};

export const indexHistory = (
  db: Database,
  hostId: string,
  env: HistoryEnv,
  input: IndexInput
): IndexOutput => {
  validate(input);
  initializeHistory(db);
  const output: IndexOutput = {
    bytesRead: 0,
    partial: false,
    removed: 0,
    saturated: false,
    sourceIds: [],
    unavailable: 0,
  };
  if (input.clear) {
    return db
      .transaction(() => {
        const row = sourcesFor(db, hostId, input.sourceId).find(
          (s) => s.id === input.sourceId
        );
        if (!row) {
          throw new NotFoundError('Unknown local history source');
        }
        markPartial(db, hostId, row.provider);
        return {
          ...output,
          partial: true,
          removed: clearDerived(db, row, 'confirmed'),
          sourceIds: [row.id],
        };
      })
      .immediate();
  }
  const path = input.path ? physicalPath(input.path) : undefined;
  const known = sourcesFor(db, hostId, input.sourceId, path);
  if (input.sourceId || input.path) {
    let previous = known.find(
      (s) =>
        s.id === input.sourceId ||
        (s.provider === input.provider && s.path === path)
    );
    if (!previous && input.provider && path) {
      previous = relocateSource(db, hostId, env, {
        path,
        provider: input.provider,
      })?.row;
    }
    const source =
      previous ??
      (input.provider && path ? { path, provider: input.provider } : null);
    if (!source) {
      throw new NotFoundError('Unknown local history source');
    }
    if (!refresh(db, hostId, env, candidate(source, previous), output, true)) {
      output.partial = true;
      markPartial(db, hostId, source.provider);
    }
  } else {
    for (const provider of ['claude', 'codex'] as const) {
      if (!input.provider || provider === input.provider) {
        discover(db, hostId, env, known, provider, output);
      }
    }
  }
  return output;
};
