import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename } from 'node:path';

import type { Identity, SourceRow } from './catalog.js';
import { parseHistoryLine } from './parse.js';
import type { HistoryItem } from './parse.js';
import { openHistorySource } from './sources.js';
import type { HistoryEnv, HistorySource } from './sources.js';
import { readHistoryWindows } from './windows.js';
import type { WindowState } from './windows.js';

export interface Page extends Identity, WindowState {
  nativeId: string | null;
  fingerprint: string;
  items: (HistoryItem & { offset: number; ordinal: number })[];
  gaps: number;
  bytesRead: number;
  pending: boolean;
  reset: boolean;
}

const identity = (stat: BigIntStats): Identity => ({
  device: String(stat.dev),
  inode: String(stat.ino),
  modifiedAt: stat.mtime.toISOString(),
  mtime: String(stat.mtimeNs),
  size: Number(stat.size),
});
export const fileInfo = (path: string): Identity | null => {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isFile() ? identity(stat) : null;
  } catch {
    return null;
  }
};

const sameFile = (left: Identity, right: Identity) =>
  left.device === right.device && left.inode === right.inode;
export const unchanged = (prior: Identity, current: Identity | null): boolean =>
  current !== null &&
  sameFile(prior, current) &&
  prior.size === current.size &&
  prior.mtime === current.mtime;

// Validate both old boundaries on growth. Metadata alone cannot tell an
// append from a truncate followed immediately by a longer replacement.
const boundaries = (fd: number, size: number) => {
  const width = Math.min(512, size);
  const data = Buffer.alloc(2 * width);
  if (
    width &&
    (readSync(fd, data, 0, width, 0) !== width ||
      readSync(fd, data, width, width, size - width) !== width)
  ) {
    throw new Error('History file changed during read');
  }
  return {
    bytes: data.length,
    hash: createHash('sha256').update(data).digest('hex'),
  };
};

const continuation = (
  prior: SourceRow | undefined,
  current: Identity,
  fd: number
) => {
  const append =
    prior &&
    !prior.cleared &&
    sameFile(prior, current) &&
    prior.size < current.size
      ? boundaries(fd, prior.size)
      : null;
  const previous =
    prior &&
    !prior.cleared &&
    (unchanged(prior, current) || append?.hash === prior.fingerprint)
      ? prior
      : null;
  const window = previous && {
    offset: previous.offset,
    partialLine: previous.partialLine,
    size: previous.size,
    tailStart: previous.tailStart,
  };
  return { previous, sampled: append?.bytes ?? 0, window };
};
const parsePage = (
  source: HistorySource,
  prior: SourceRow | undefined,
  current: Identity,
  fd: number
): Page => {
  const { window, previous, sampled } = continuation(prior, current, fd);
  const { state, lines, gaps, bytesRead } = readHistoryWindows(
    fd,
    current.size,
    window
  );
  const fingerprint = boundaries(fd, current.size);
  const file = basename(source.path, '.jsonl');
  const subagent = file.startsWith('agent-');
  const expected = source.provider === 'codex' ? file.slice(-36) : file;
  const page: Page = {
    ...current,
    ...state,
    bytesRead: bytesRead + fingerprint.bytes + sampled,
    fingerprint: fingerprint.hash,
    gaps: (previous?.gaps ?? 0) + gaps,
    items: [],
    nativeId: previous ? previous.nativeId : expected,
    pending: previous?.size === current.size && previous.pending === 1,
    reset: prior !== undefined && previous === null,
  };
  for (const { line, offset } of lines) {
    const parsed = parseHistoryLine(source.provider, line);
    // A Claude subagent may report its parent's sessionId. Never assign its
    // content to that parent's registered identity.
    if (
      !subagent &&
      parsed.nativeId !== undefined &&
      parsed.nativeId !== expected
    ) {
      page.nativeId = null;
      page.gaps += 1;
    }
    if (parsed.malformed) {
      if (offset === state.partialLine) {
        page.pending = true;
      } else {
        page.gaps += 1;
      }
    }
    for (const [ordinal, item] of parsed.items.entries()) {
      page.items.push({ ...item, offset, ordinal });
    }
  }
  return page;
};

export const readPage = (
  env: HistoryEnv,
  source: HistorySource,
  prior?: SourceRow
): Page => {
  const fd = openHistorySource(env, source);
  try {
    const current = identity(fstatSync(fd, { bigint: true }));
    const page = parsePage(source, prior, current, fd);
    if (
      !unchanged(current, identity(fstatSync(fd, { bigint: true }))) ||
      !unchanged(current, fileInfo(source.path))
    ) {
      throw new Error('History file changed during read');
    }
    return page;
  } finally {
    closeSync(fd);
  }
};
