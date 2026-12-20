import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { executeTrail } from '@ontrails/core';

import { createOutpostWakeBridgeHandler } from '../src/events/outpost-bridge.js';
import type { OutpostWakeDeliverable } from '../src/events/outpost-bridge.js';
import { signStandardWebhook } from '../src/events/webhooks.js';
import { openInvocationLedger } from '../src/hosted/ledger.js';
import { identityStoreResource } from '../src/services/identity.js';
import {
  defaultIdentityStoreDependencies,
  openIdentityDatabase,
} from '../src/store/identity/database.js';
import { normalizeLegacyStationIntentJson } from '../src/store/identity/host-migration.js';
import { validateIdentityId } from '../src/store/identity/ids.js';
import { IdentityStore } from '../src/store/identity/store.js';
import { agentRegister } from '../src/trails/agent-admin.js';
import { operatorPermit } from './operator-permit-fixture.js';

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

      CREATE TABLE native_keys (
        station_id TEXT NOT NULL,
        provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity')),
        profile_key TEXT NOT NULL,
        native_conversation_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        PRIMARY KEY(station_id, provider, profile_key, native_conversation_id),
        UNIQUE(station_id, provider, profile_key, native_conversation_id, conversation_id),
        FOREIGN KEY(station_id) REFERENCES stations(id),
        FOREIGN KEY(station_id, provider, conversation_id)
          REFERENCES conversations(station_id, provider, id)
      ) STRICT;

      CREATE TABLE aliases (
        station_id TEXT NOT NULL,
        provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity')),
        alias_norm TEXT NOT NULL,
        alias_display TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(station_id, provider, alias_norm),
        FOREIGN KEY(station_id) REFERENCES stations(id),
        FOREIGN KEY(station_id, provider, conversation_id)
          REFERENCES conversations(station_id, provider, id)
      ) STRICT;

      CREATE TABLE runtime_bindings (
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        generation INTEGER NOT NULL CHECK(generation > 0),
        station_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        profile_key TEXT NOT NULL,
        native_conversation_id TEXT NOT NULL,
        rex_server TEXT,
        rex_instance_id TEXT,
        rex_session_id TEXT,
        rex_block_id TEXT,
        process_pid INTEGER,
        authority TEXT NOT NULL CHECK(authority IN ('observe', 'manage')),
        bound_at TEXT NOT NULL,
        ended_at TEXT,
        is_current INTEGER NOT NULL CHECK(is_current IN (0, 1)),
        PRIMARY KEY(conversation_id, generation),
        FOREIGN KEY(station_id, provider, profile_key, native_conversation_id, conversation_id)
          REFERENCES native_keys(station_id, provider, profile_key, native_conversation_id, conversation_id)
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

  test('Trails inputs accept migrated st_ host IDs, intents normalize stationId, Outpost bridge accepts legacy webhooks, and hosted ledger migrates /stations/ scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatch-host-compat-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'legacy.sqlite');
    createLegacyStationDatabase(dbPath);

    const opened = openIdentityDatabase(dbPath);
    const db = opened.unwrap();
    try {
      const store = new IdentityStore(db, defaultIdentityStoreDependencies);
      const registered = await executeTrail(
        agentRegister,
        {
          hostId: 'st_0123456789abcdefghjkmnpqrs',
          nativeSessionId: '11111111-1111-4111-8111-111111111111',
          operatorReference: 'migration-test',
          profileKey: 'default',
          provider: 'codex',
        },
        {
          ctx: { permit: operatorPermit },
          resources: { [identityStoreResource.id]: store },
        }
      );
      expect(registered.isOk()).toBe(true);
    } finally {
      db.close();
    }

    // Legacy launch intent JSON normalizes top-level and nested workspace stationId -> hostId
    const legacyIntent = JSON.stringify({
      target: {
        stationId: 'st_0123456789abcdefghjkmnpqrs',
        workspace: {
          server: 'local',
          stationId: 'st_0123456789abcdefghjkmnpqrs',
        },
      },
    });
    const newIntent = JSON.stringify({
      target: {
        hostId: 'st_0123456789abcdefghjkmnpqrs',
        workspace: { hostId: 'st_0123456789abcdefghjkmnpqrs', server: 'local' },
      },
    });
    expect(normalizeLegacyStationIntentJson(legacyIntent)).toBe(
      normalizeLegacyStationIntentJson(newIntent)
    );

    // Outpost wake bridge accepts signed pre-upgrade webhook envelope carrying stationId
    const secret = `whsec_${Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')}`;
    const rawBody = JSON.stringify({
      blockId: 'blk-1',
      completionSeq: 2,
      conversationId: 'rs_0123456789abcdefghjkmnpqrs',
      correlationId: 'corr-1',
      detail: {},
      eventId: 'evt-legacy-1',
      kind: 'session.turn_stopped',
      occurredAt: '2026-12-09T00:00:00.000Z',
      provider: 'codex',
      schemaVersion: 1,
      stationId: 'st_0123456789abcdefghjkmnpqrs',
    });
    const timestampSec = Math.floor(Date.now() / 1000);
    const sig = signStandardWebhook({
      payload: rawBody,
      secret,
      timestampSec,
      webhookId: 'msg_legacy_1',
    });
    const delivered: OutpostWakeDeliverable[] = [];
    const bridge = createOutpostWakeBridgeHandler({
      onWake: (wake) => {
        delivered.push(wake);
      },
      secret,
    });
    const res = await bridge(
      new Request('http://127.0.0.1/wake', {
        body: rawBody,
        headers: {
          'content-type': 'application/json',
          'webhook-id': 'msg_legacy_1',
          'webhook-signature': sig,
          'webhook-timestamp': String(timestampSec),
        },
        method: 'POST',
      })
    );
    expect(res.status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.hostId).toBe('st_0123456789abcdefghjkmnpqrs');

    // Hosted invocation ledger migrates /stations/<id> scope rows to /hosts/<id>
    const ledgerPath = join(dir, 'ledger.sqlite');
    const oldLedger = openInvocationLedger(
      ledgerPath,
      'https://gw.example.com/stations/st_0123456789abcdefghjkmnpqrs'
    );
    oldLedger.admit('inv-1');
    oldLedger.approve('inv-1', () => '{"ok":true}');
    oldLedger.close();

    const newLedger = openInvocationLedger(
      ledgerPath,
      'https://gw.example.com/hosts/st_0123456789abcdefghjkmnpqrs'
    );
    try {
      expect(newLedger.wasExecuted('inv-1')).toBe(true);
      expect(newLedger.pendingAck()).toBe('inv-1');
    } finally {
      newLedger.close();
    }
  });
});
