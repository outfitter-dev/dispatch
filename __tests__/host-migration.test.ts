import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  defaultIdentityStoreDependencies,
  openIdentityDatabase,
} from '../src/store/identity/database.js';
import { validateIdentityId } from '../src/store/identity/ids.js';
import { IdentityStore } from '../src/store/identity/store.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

const createLegacyStationDatabase = (dbPath: string): void => {
  const db = new Database(dbPath, { create: true, strict: true });
  try {
    db.run('PRAGMA foreign_keys = ON');
    db.run(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO schema_migrations(version, applied_at) VALUES
        (1, '2026-12-01T00:00:00.000Z'),
        (7, '2026-12-01T00:00:00.000Z');

      CREATE TABLE stations (
        id TEXT PRIMARY KEY CHECK(
          substr(id, 1, 3) = 'st_' AND
          length(id) = 29 AND
          substr(id, 4, 1) GLOB '[0-7]' AND
          substr(id, 4) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'
        ),
        name TEXT NOT NULL,
        name_norm TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE conversations (
        id TEXT PRIMARY KEY CHECK(
          substr(id, 1, 3) = 'rs_' AND
          length(id) = 29 AND
          substr(id, 4, 1) GLOB '[0-7]' AND
          substr(id, 4) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'
        ),
        station_id TEXT NOT NULL,
        provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity')),
        parent_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(station_id, provider, id),
        FOREIGN KEY(station_id) REFERENCES stations(id),
        FOREIGN KEY(station_id, provider, parent_id)
          REFERENCES conversations(station_id, provider, id)
      ) STRICT;

      CREATE TABLE worker_event_cursors (
        station_id TEXT PRIMARY KEY,
        last_event_id INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      ) STRICT;

      INSERT INTO stations (id, name, name_norm, created_at)
      VALUES ('st_0123456789abcdefghjkmnpqrs', 'mini', 'mini', '2026-12-01T00:00:00.000Z');

      INSERT INTO conversations (id, station_id, provider, parent_id, created_at)
      VALUES (
        'rs_0123456789abcdefghjkmnpqrs',
        'st_0123456789abcdefghjkmnpqrs',
        'codex',
        NULL,
        '2026-12-01T00:01:00.000Z'
      );

      INSERT INTO worker_event_cursors (station_id, last_event_id, updated_at)
      VALUES ('st_0123456789abcdefghjkmnpqrs', 42, '2026-12-01T00:02:00.000Z');
    `);
  } finally {
    db.close();
  }
};

describe('Migration 9: station-to-host schema migration (DIS-160)', () => {
  test('losslessly migrates legacy stations and station_id tables to hosts and host_id while allowing new ho_ hosts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatch-host-migration-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'legacy.sqlite');
    createLegacyStationDatabase(dbPath);

    const opened = openIdentityDatabase(dbPath);
    expect(opened.isOk()).toBe(true);
    const db = opened.unwrap();
    try {
      const store = new IdentityStore(db, defaultIdentityStoreDependencies);

      // Legacy st_ host row is preserved and readable via ensureHost / hasHost
      expect(store.hasHost('st_0123456789abcdefghjkmnpqrs')).toBe(true);
      const mini = store.ensureHost({ name: 'mini' }).unwrap();
      expect(mini.id).toBe('st_0123456789abcdefghjkmnpqrs');
      expect(mini.name).toBe('mini');

      // New hosts receive canonical ho_ identities in the migrated hosts table
      const studio = store.ensureHost({ name: 'studio' }).unwrap();
      expect(studio.id.startsWith('ho_')).toBe(true);
      expect(validateIdentityId(studio.id, 'ho').isOk()).toBe(true);
      expect(validateIdentityId(mini.id, 'ho').isOk()).toBe(true);

      // Existing conversation and feature table rows survived under host_id
      const conversation = store
        .getConversation('rs_0123456789abcdefghjkmnpqrs')
        .unwrap();
      expect(conversation.hostId).toBe('st_0123456789abcdefghjkmnpqrs');

      const cursor = db
        .query<{ host_id: string; last_event_id: number }, []>(
          'SELECT host_id, last_event_id FROM worker_event_cursors'
        )
        .get();
      expect(cursor).toEqual({
        host_id: 'st_0123456789abcdefghjkmnpqrs',
        last_event_id: 42,
      });

      // Legacy table is gone, foreign key integrity is clean, migration 9 recorded
      expect(
        db
          .query(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'stations'"
          )
          .get()
      ).toBeNull();
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(
        db.query('SELECT 1 FROM schema_migrations WHERE version = 9').get()
      ).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
