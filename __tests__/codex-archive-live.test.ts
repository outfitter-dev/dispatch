import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCodexArchiveAdapter } from '../src/providers/codex-archive.js';
import type { ProviderArchiveRequest } from '../src/providers/archive.js';

/**
 * Round-trips a synthetic session through the installed `codex` CLI in a
 * temporary CODEX_HOME, never the live ~/.codex. Opt in with
 * DISPATCH_CODEX_ARCHIVE_LIVE=1 on a machine with Codex installed.
 */
const CODEX = Bun.which('codex');
const LIVE = process.env.DISPATCH_CODEX_ARCHIVE_LIVE === '1' && CODEX !== null;
const SESSION_ID = crypto.randomUUID();
const temporaryDirectories: string[] = [];

const writeSession = (codexHome: string): void => {
  const folder = join(codexHome, 'sessions', '2026', '12', '19');
  mkdirSync(folder, { recursive: true });
  const meta = {
    payload: {
      cli_version: 'dispatch-test',
      cwd: codexHome,
      id: SESSION_ID,
      originator: 'dispatch-test',
      source: 'cli',
      timestamp: '2026-12-19T10:00:00.000Z',
    },
    timestamp: '2026-12-19T10:00:00.000Z',
    type: 'session_meta',
  };
  writeFileSync(
    join(folder, `rollout-2026-12-19T10-00-00-${SESSION_ID}.jsonl`),
    `${JSON.stringify(meta)}\n`
  );
};

const request = (
  action: ProviderArchiveRequest['action']
): ProviderArchiveRequest => ({
  action,
  conversationId: 'cv_00000000000000000000000001',
  force: false,
  hostId: 'ho_00000000000000000000000001',
  localHost: true,
  nativeKeys: [{ nativeConversationId: SESSION_ID, profileKey: 'default' }],
  provider: 'codex',
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('Codex archive adapter against the installed codex', () => {
  test.skipIf(!LIVE)(
    'archives and restores a session idempotently in a temporary CODEX_HOME',
    async () => {
      const codexHome = mkdtempSync(join(tmpdir(), 'dispatch-codex-home-'));
      temporaryDirectories.push(codexHome);
      writeSession(codexHome);
      const adapter = createCodexArchiveAdapter({
        codexHome,
        codexPath: CODEX ?? undefined,
      });

      expect(await adapter.sync(request('archive'))).toEqual({
        status: 'synced',
      });
      expect(await adapter.sync(request('archive'))).toEqual({
        status: 'synced',
      });
      const archived = join(codexHome, 'archived_sessions');
      expect(existsSync(archived) && readdirSync(archived).length > 0).toBe(
        true
      );

      expect(await adapter.sync(request('unarchive'))).toEqual({
        status: 'synced',
      });
      expect(await adapter.sync(request('unarchive'))).toEqual({
        status: 'synced',
      });
    },
    60_000
  );
});
