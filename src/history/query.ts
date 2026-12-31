import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';

import { ValidationError } from '@ontrails/core';

import { cursorRecoveryMessage } from '../inspection/cursor.js';
import { hasHistory, incomplete, sourcesFor } from './catalog.js';
import type { SourceRow } from './catalog.js';
import type { HistoryInput, HistoryOutput } from './contract.js';
import { inventoryStatus } from './inventory.js';
import { fileInfo, unchanged } from './page.js';

type Summary = HistoryOutput['sources'][number];
type Item = HistoryOutput['items'][number];

const summarize = (row: SourceRow): Summary => {
  const {
    id,
    provider,
    agentId,
    nativeId,
    device,
    inode,
    modifiedAt,
    indexedAt,
    size,
    offset,
    tailStart,
    itemCount,
    gaps,
  } = row;
  let status: Summary['status'] = incomplete(row) ? 'partial' : 'complete';
  if (!unchanged(row, fileInfo(row.path))) {
    status = 'stale';
  }
  return {
    agentId,
    device,
    gaps,
    id,
    indexedAt,
    inode,
    itemCount,
    modifiedAt,
    nativeId,
    offset,
    provider,
    size,
    status,
    tailStart,
  };
};

const validate = (input: HistoryInput) => {
  if (input.mode === 'read' && !input.agentId && !input.sourceId) {
    throw new ValidationError('Select one source ID or agent ID to read');
  }
  if (
    input.mode === 'list' &&
    (input.itemType ||
      input.tool ||
      input.filePath ||
      input.text ||
      input.from ||
      input.to)
  ) {
    throw new ValidationError('Use search or read for item filters');
  }
  if (
    input.from &&
    input.to &&
    Date.parse(input.from) >= Date.parse(input.to)
  ) {
    throw new ValidationError('The start time must precede the end time');
  }
};

const pageCursor = (hostId: string, rows: SourceRow[], input: HistoryInput) => {
  const { cursor, limit, ...filters } = input;
  const snapshot = rows.map((s) => [s.id, s.revision, s.agentId]);
  const key = createHash('sha256')
    .update(JSON.stringify([hostId, filters, snapshot]))
    .digest('hex');
  const encode = (offset: number) =>
    Buffer.from(`${key}:${offset}`).toString('base64url');
  let skip = 0;
  if (cursor) {
    skip = Number(
      Buffer.from(cursor, 'base64url').toString('utf-8').split(':')[1]
    );
    if (
      !Number.isSafeInteger(skip) ||
      skip < 1 ||
      skip > 100_000 ||
      cursor !== encode(skip)
    ) {
      throw new ValidationError(cursorRecoveryMessage);
    }
  }
  return { next: encode(skip + limit), skip };
};

const readItems = (
  db: Database,
  sources: Summary[],
  input: HistoryInput,
  skip: number
): Item[] => {
  if (!sources.length) {
    return [];
  }
  const filters = [`source_id IN (${sources.map(() => '?').join(',')})`];
  const params: (number | string)[] = sources.map((s) => s.id);
  const where = (condition: string, value?: string) => {
    if (value !== undefined) {
      filters.push(condition);
      params.push(value);
    }
  };
  where('kind=?', input.itemType);
  where('tool=?', input.tool);
  where('instr(file_path,?)>0', input.filePath);
  where('instr(lower(text),lower(?))>0', input.text);
  where('timestamp>=?', input.from && new Date(input.from).toISOString());
  where('timestamp<?', input.to && new Date(input.to).toISOString());
  const order =
    input.mode === 'read'
      ? 'source_id,offset,ordinal'
      : 'timestamp DESC,source_id DESC,offset DESC,ordinal DESC';
  const statement = db.prepare<
    Omit<Item, 'truncated'> & { truncated: number },
    (string | number)[]
  >(`
  SELECT source_id AS sourceId,offset,ordinal,timestamp,kind,text,tool,file_path AS filePath,truncated
  FROM history_items WHERE ${filters.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`);
  try {
    return statement
      .all(...params, input.limit + 1, skip)
      .map((item) => ({ ...item, truncated: item.truncated === 1 }));
  } finally {
    statement.finalize();
  }
};

export const queryHistory = (
  db: Database,
  hostId: string,
  input: HistoryInput
): HistoryOutput => {
  validate(input);
  return db.transaction(() => {
    const ready = hasHistory(db);
    const rows = ready
      ? sourcesFor(db, hostId, input.sourceId).filter(
          (s) =>
            (!input.sourceId || s.id === input.sourceId) &&
            (!input.provider || s.provider === input.provider) &&
            (!input.agentId ||
              input.agentId === s.agentId ||
              input.agentId === s.nativeId)
        )
      : [];
    const { skip, next } = pageCursor(hostId, rows, input);
    if (
      input.mode === 'read' &&
      rows.some((row) => row.provider !== rows[0]?.provider)
    ) {
      throw new ValidationError(
        'This native ID matches multiple providers. Select a provider or source ID to read.'
      );
    }
    const summaries = rows.map(summarize);
    // Report gaps across the entire search scope even if no item matched.
    const inventory = ready
      ? inventoryStatus(db, hostId, input, rows)
      : { partial: true, stale: false };
    const stale =
      inventory.stale || summaries.some((s) => s.status === 'stale');
    const partial =
      inventory.partial || summaries.some((s) => s.status !== 'complete');
    const { limit } = input;
    if (input.mode === 'list') {
      return {
        items: [],
        nextCursor: summaries.length > skip + limit ? next : null,
        partial,
        sources: summaries.slice(skip, skip + limit),
        stale,
      };
    }
    const page = readItems(db, summaries, input, skip);
    const items = page.slice(0, limit);
    const ids = new Set(items.map((item) => item.sourceId));
    const sources = items.length
      ? summaries.filter((s) => ids.has(s.id))
      : summaries.slice(0, limit);
    return {
      items,
      nextCursor: page.length > limit ? next : null,
      partial,
      sources,
      stale,
    };
  })();
};
