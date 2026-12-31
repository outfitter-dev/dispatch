import type { Database } from 'bun:sqlite';

import type { SourceRow } from './catalog.js';
import type { HistoryInput } from './contract.js';

import { directoryStamp } from './sources.js';

export const inventoryStatus = (
  db: Database,
  hostId: string,
  input: HistoryInput,
  rows: SourceRow[]
) => {
  if (input.sourceId) {
    return { partial: !rows.length, stale: false };
  }
  const scans = db
    .query<
      { provider: string; incomplete: number; directories: string },
      [string]
    >(
      'SELECT provider,incomplete,directories FROM history_scans WHERE host_id=?'
    )
    .all(hostId);
  const selected = new Set(
    input.provider ? [input.provider] : ['claude', 'codex']
  );
  if (input.agentId?.startsWith('rs_') && rows.length && !input.provider) {
    selected.clear();
    for (const row of rows) {
      selected.add(row.provider);
    }
  }
  let partial = false;
  for (const provider of selected) {
    const scan = scans.find((s) => s.provider === provider);
    if (!scan) {
      partial = true;
      continue;
    }
    partial ||= scan.incomplete === 1;
    const directories: Record<string, string | null> = JSON.parse(
      scan.directories
    );
    for (const [path, stamp] of Object.entries(directories)) {
      if (directoryStamp(path) !== stamp) {
        return { partial: true, stale: true };
      }
    }
  }
  return { partial, stale: false };
};
