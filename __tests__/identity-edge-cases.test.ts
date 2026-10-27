import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';

import {
  AlreadyExistsError,
  ConflictError,
  InternalError,
  ValidationError,
} from '@ontrails/core';

import {
  createIdentityId,
  validateIdentityId,
} from '../src/store/identity/ids.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
  NativeKey,
  RegisterConversationInput,
} from '../src/store/identity/types.js';

const directories: string[] = [];

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-identity-edge-'));
  directories.push(directory);
  return join(directory, 'identity.sqlite');
};

const fixedDependencies = (): IdentityStoreDependencies => {
  let stationSequence = 0;
  let conversationSequence = 0;
  return {
    clock: () => '2026-10-26T22:00:00.000Z',
    idGenerator: (kind: IdentityIdKind) => {
      if (kind === 'st') {
        stationSequence += 1;
        return `st_${stationSequence.toString().padStart(26, '0')}`;
      }
      conversationSequence += 1;
      return `rs_${conversationSequence.toString().padStart(26, '0')}`;
    },
  };
};

const registration = (
  stationId: string,
  nativeConversationId: string,
  overrides: Partial<RegisterConversationInput> = {}
): RegisterConversationInput => ({
  nativeConversationId,
  profileKey: 'default',
  provider: 'codex',
  stationId,
  ...overrides,
});

const nativeKeyLookup = (sql: string): boolean =>
  sql.includes('JOIN native_keys') &&
  sql.includes('n.native_conversation_id = ?');

/**
 * Commits the winning native key in the gap between fork's pre-check and its
 * registration transaction. Optionally hides that row from the transaction
 * read so the losing insert hits the unique constraint.
 */
const competeForNativeKey = (
  database: Database,
  insertWinner: () => void,
  hideTransactionMatch: boolean
): (() => void) => {
  const query = database.query.bind(database);
  const wrapped = new WeakSet<object>();
  let nativeLookups = 0;
  database.query = ((sql: string) => {
    const statement = query(sql);
    if (!nativeKeyLookup(sql) || wrapped.has(statement)) {
      return statement;
    }
    wrapped.add(statement);
    const get = statement.get.bind(statement);
    statement.get = ((...parameters: Parameters<typeof get>) => {
      const row = get(...parameters);
      nativeLookups += 1;
      if (nativeLookups === 1) {
        insertWinner();
      }
      return hideTransactionMatch && nativeLookups === 2 ? null : row;
    }) as typeof statement.get;
    return statement;
  }) as typeof database.query;
  return () => {
    database.query = query as typeof database.query;
  };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('identity edge cases', () => {
  test('generates lowercase 128-bit Crockford identities', () => {
    const generated = new Set<string>();
    for (let index = 0; index < 100; index += 1) {
      const id = createIdentityId('rs');
      expect(id).toMatch(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/);
      generated.add(id);
    }
    expect(generated.size).toBe(100);
    expect(validateIdentityId(`rs_${'z'.repeat(26)}`, 'rs').isErr()).toBe(true);
  });

  test('reconciles explicit station IDs instead of silently retargeting', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const firstId = `st_${'0'.repeat(25)}1`;
    const secondId = `st_${'0'.repeat(25)}2`;
    const station = store
      .ensureStation({ id: firstId, name: 'Studio' })
      .unwrap();

    expect(
      store.ensureStation({ id: firstId, name: 'studio' }).unwrap()
    ).toEqual(station);
    const changedId = store.ensureStation({ id: secondId, name: 'Studio' });
    expect(changedId.isErr()).toBe(true);
    if (changedId.isErr()) {
      expect(changedId.error).toBeInstanceOf(ConflictError);
    }
    const changedName = store.ensureStation({ id: firstId, name: 'Mini' });
    expect(changedName.isErr()).toBe(true);
    if (changedName.isErr()) {
      expect(changedName.error).toBeInstanceOf(ConflictError);
    }
    store.close();
  });

  test('rejects over-width IDs at both domain and database boundaries', () => {
    const dependencies: IdentityStoreDependencies = {
      clock: () => '2026-10-26T22:00:00.000Z',
      idGenerator: (kind) => `${kind}_${'z'.repeat(26)}`,
    };
    const store = openIdentityStore(temporaryDatabase(), dependencies).unwrap();
    const station = store.ensureStation({ name: 'Studio' });
    expect(station.isErr()).toBe(true);
    if (station.isErr()) {
      expect(station.error).toBeInstanceOf(ValidationError);
    }
    expect(() =>
      store
        .databaseConnection()
        .run(
          'INSERT INTO stations(id, name, name_norm, created_at) VALUES (?, ?, ?, ?)',
          [
            `st_${'z'.repeat(26)}`,
            'Injected',
            'injected',
            '2026-10-26T22:00:00.000Z',
          ]
        )
    ).toThrow();
    store.close();
  });

  test('enforces conversation provenance through the shared database handle', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const studio = store.ensureStation({ name: 'Studio' }).unwrap();
    const mini = store.ensureStation({ name: 'Mini' }).unwrap();
    const { conversation } = store
      .registerConversation(registration(studio.id, 'native-1'))
      .unwrap();
    const database = store.databaseConnection();

    expect(() =>
      database.run(
        'INSERT INTO aliases(station_id, provider, alias_norm, alias_display, conversation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [
          mini.id,
          'codex',
          'wrong-station',
          'wrong-station',
          conversation.id,
          '2026-10-26T22:00:00.000Z',
        ]
      )
    ).toThrow();
    expect(() =>
      database.run(
        'INSERT INTO native_keys(station_id, provider, profile_key, native_conversation_id, conversation_id, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
        [
          studio.id,
          'claude',
          'default',
          'wrong-provider',
          conversation.id,
          '2026-10-26T22:00:00.000Z',
        ]
      )
    ).toThrow();
    store.close();
  });

  test('assigns aliases idempotently and honors provider qualifiers', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const codex = store
      .registerConversation(
        registration(station.id, 'codex-1', { alias: 'reviewer' })
      )
      .unwrap().conversation;
    const claude = store
      .registerConversation(
        registration(station.id, 'claude-1', {
          alias: 'reviewer',
          provider: 'claude',
        })
      )
      .unwrap().conversation;

    expect(
      store.assignAlias({ alias: 'Reviewer', conversationId: codex.id }).isOk()
    ).toBe(true);
    const conflict = store.assignAlias({
      alias: 'reviewer',
      conversationId: store
        .registerConversation(registration(station.id, 'codex-2'))
        .unwrap().conversation.id,
    });
    expect(conflict.isErr()).toBe(true);
    if (conflict.isErr()) {
      expect(conflict.error).toBeInstanceOf(AlreadyExistsError);
    }
    expect(
      store
        .resolveConversation({
          reference: '@codex/reviewer',
          stationId: station.id,
        })
        .unwrap()
    ).toEqual(codex);
    expect(
      store
        .resolveConversation({
          reference: '@claude/reviewer',
          stationId: station.id,
        })
        .unwrap()
    ).toEqual(claude);
    const qualifierConflict = store.resolveConversation({
      provider: 'claude',
      reference: '@codex/reviewer',
      stationId: station.id,
    });
    expect(qualifierConflict.isErr()).toBe(true);
    if (qualifierConflict.isErr()) {
      expect(qualifierConflict.error).toBeInstanceOf(ConflictError);
    }
    store.close();
  });

  test('reserves the rs_ namespace for canonical conversation references', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    for (const alias of ['rs_reviewer', `rs_${'0'.repeat(26)}`]) {
      const registered = store.registerConversation(
        registration(station.id, `native-${alias}`, { alias })
      );
      expect(registered.isErr()).toBe(true);
      if (registered.isErr()) {
        expect(registered.error).toBeInstanceOf(ValidationError);
        expect(registered.error.message).toContain('reserved');
      }
    }
    expect(store.listConversations().unwrap()).toEqual([]);

    const { conversation } = store
      .registerConversation(registration(station.id, 'native-valid'))
      .unwrap();
    const assigned = store.assignAlias({
      alias: 'RS_builder',
      conversationId: conversation.id,
    });
    expect(assigned.isErr()).toBe(true);
    if (assigned.isErr()) {
      expect(assigned.error).toBeInstanceOf(ValidationError);
      expect(assigned.error.message).toContain('reserved');
    }
    store.close();
  });

  test('rejects mismatched fork provenance and changed lineage on resume', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const firstParent = store
      .registerConversation(registration(station.id, 'parent-1'))
      .unwrap().conversation;
    const secondParent = store
      .registerConversation(registration(station.id, 'parent-2'))
      .unwrap().conversation;
    store
      .registerConversation(
        registration(station.id, 'child', { parentId: firstParent.id })
      )
      .unwrap();

    const changedLineage = store.registerConversation(
      registration(station.id, 'child', { parentId: secondParent.id })
    );
    expect(changedLineage.isErr()).toBe(true);
    if (changedLineage.isErr()) {
      expect(changedLineage.error).toBeInstanceOf(ConflictError);
    }
    const changedProvider = store.forkConversation({
      ...registration(station.id, 'claude-child', {
        provider: 'claude',
      }),
      parentId: firstParent.id,
    });
    expect(changedProvider.isErr()).toBe(true);
    if (changedProvider.isErr()) {
      expect(changedProvider.error).toBeInstanceOf(ConflictError);
    }
    const changedProfile = store.forkConversation({
      ...registration(station.id, 'profile-child', {
        profileKey: 'account-b',
      }),
      parentId: firstParent.id,
    });
    expect(changedProfile.isErr()).toBe(true);
    if (changedProfile.isErr()) {
      expect(changedProfile.error).toBeInstanceOf(ConflictError);
    }
    store.close();
  });

  test('rolls back a post-write domain error returned from a transaction', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const existing = store
      .registerConversation(registration(station.id, 'existing'))
      .unwrap().conversation;
    const database = store.databaseConnection();
    database.run(`
      CREATE TRIGGER claim_alias_after_preflight
      AFTER INSERT ON native_keys
      WHEN NEW.native_conversation_id = 'domain-error'
      BEGIN
        INSERT INTO aliases(
          station_id,
          provider,
          alias_norm,
          alias_display,
          conversation_id,
          created_at
        ) VALUES (
          NEW.station_id,
          NEW.provider,
          'claimed-late',
          'claimed-late',
          '${existing.id}',
          '2026-10-26T22:00:00.000Z'
        );
      END
    `);

    const rejected = store.registerConversation(
      registration(station.id, 'domain-error', { alias: 'claimed-late' })
    );
    expect(rejected.isErr()).toBe(true);
    if (rejected.isErr()) {
      expect(rejected.error).toBeInstanceOf(AlreadyExistsError);
    }
    expect(store.listConversations().unwrap()).toEqual([existing]);
    const nativeRow = database
      .query<{ count: number }, [string]>(
        'SELECT count(*) AS count FROM native_keys WHERE native_conversation_id = ?'
      )
      .get('domain-error');
    expect(nativeRow?.count).toBe(0);
    store.close();
  });

  test('rolls back conversation and native-key inserts when a later write fails', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const database = store.databaseConnection();
    database.run(`
      CREATE TRIGGER reject_test_alias
      BEFORE INSERT ON aliases
      WHEN NEW.alias_norm = 'reject'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic alias failure');
      END
    `);

    const rejected = store.registerConversation(
      registration(station.id, 'native-rejected', { alias: 'reject' })
    );
    expect(rejected.isErr()).toBe(true);
    if (rejected.isErr()) {
      expect(rejected.error).toBeInstanceOf(InternalError);
    }
    expect(store.listConversations().unwrap()).toEqual([]);
    const nativeRows = database
      .query<{ count: number }, []>('SELECT count(*) AS count FROM native_keys')
      .get();
    expect(nativeRows?.count).toBe(0);

    database.run('DROP TRIGGER reject_test_alias');
    expect(
      store
        .registerConversation(registration(station.id, 'native-rejected'))
        .unwrap().created
    ).toBe(true);
    store.close();
  });

  test('keeps omitted authority observational and fences another connection', () => {
    const path = temporaryDatabase();
    const store = openIdentityStore(path, fixedDependencies()).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const { conversation } = store
      .registerConversation(registration(station.id, 'native-1'))
      .unwrap();
    const second = openIdentityStore(path, fixedDependencies()).unwrap();
    const nativeKey: NativeKey = {
      nativeConversationId: 'native-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    };

    const first = store
      .bindRuntime({
        conversationId: conversation.id,
        expectedGeneration: 0,
        nativeKey,
        rexBlockId: 'block-1',
      })
      .unwrap();
    const changed = second
      .bindRuntime({
        conversationId: conversation.id,
        expectedGeneration: first.generation,
        nativeKey,
        rexBlockId: 'block-2',
      })
      .unwrap();
    expect(changed).toMatchObject({ authority: 'observe', generation: 2 });
    const stale = store.bindRuntime({
      authority: 'manage',
      conversationId: conversation.id,
      expectedGeneration: first.generation,
      nativeKey,
      rexBlockId: 'block-3',
    });
    expect(stale.isErr()).toBe(true);
    if (stale.isErr()) {
      expect(stale.error).toBeInstanceOf(ConflictError);
    }
    const cycled = second
      .bindRuntime({
        conversationId: conversation.id,
        expectedGeneration: changed.generation,
        nativeKey,
        rexBlockId: 'block-1',
      })
      .unwrap();
    const oldExactRetry = store.bindRuntime({
      conversationId: conversation.id,
      expectedGeneration: 0,
      nativeKey,
      rexBlockId: 'block-1',
    });
    expect(oldExactRetry.isErr()).toBe(true);
    if (oldExactRetry.isErr()) {
      expect(oldExactRetry.error).toBeInstanceOf(ConflictError);
    }
    expect(store.currentBinding(conversation.id).unwrap()).toEqual(cycled);
    const invalidGeneration = store.bindRuntime({
      conversationId: conversation.id,
      expectedGeneration: -1,
      nativeKey,
      rexBlockId: 'block-3',
    });
    expect(invalidGeneration.isErr()).toBe(true);
    if (invalidGeneration.isErr()) {
      expect(invalidGeneration.error).toBeInstanceOf(ValidationError);
    }
    second.close();
    store.close();
  });

  test('resolves canonical IDs independently of alias station scope', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      fixedDependencies()
    ).unwrap();
    const studio = store.ensureStation({ name: 'Studio' }).unwrap();
    const mini = store.ensureStation({ name: 'Mini' }).unwrap();
    const { conversation } = store
      .registerConversation(
        registration(studio.id, 'native-1', { alias: 'builder' })
      )
      .unwrap();

    expect(
      store
        .resolveConversation({ reference: conversation.id, stationId: mini.id })
        .unwrap()
    ).toEqual(conversation);
    expect(
      store
        .resolveConversation({ reference: 'builder', stationId: mini.id })
        .isErr()
    ).toBe(true);
    store.close();
  });

  test('does not keep an alias when a raced fork loses the native key', () => {
    const path = temporaryDatabase();
    const dependencies = fixedDependencies();
    const store = openIdentityStore(path, dependencies).unwrap();
    const winner = openIdentityStore(path, dependencies).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const parent = store
      .registerConversation(registration(station.id, 'parent'))
      .unwrap().conversation;
    const restore = competeForNativeKey(
      store.databaseConnection(),
      () => {
        winner
          .registerConversation(
            registration(station.id, 'fork-native', { parentId: parent.id })
          )
          .unwrap();
      },
      false
    );

    try {
      const raced = store.forkConversation({
        ...registration(station.id, 'fork-native', { alias: 'racer' }),
        parentId: parent.id,
      });
      expect(raced.isErr()).toBe(true);
      if (raced.isErr()) {
        expect(raced.error).toBeInstanceOf(ConflictError);
        expect(raced.error.message).toBe(
          'Fork requires a new native conversation'
        );
      }
      const aliasCount = store
        .databaseConnection()
        .query<{ count: number }, [string]>(
          'SELECT count(*) AS count FROM aliases WHERE alias_norm = ?'
        )
        .get('racer');
      expect(aliasCount?.count).toBe(0);
      const reconciled = store
        .registerConversation(
          registration(station.id, 'fork-native', {
            alias: 'racer',
            parentId: parent.id,
          })
        )
        .unwrap();
      expect(reconciled.created).toBe(false);
      expect(reconciled.conversation.parentId).toBe(parent.id);
    } finally {
      restore();
      winner.close();
      store.close();
    }
  });

  test('does not keep an alias when a raced fork insert loses uniqueness', () => {
    const path = temporaryDatabase();
    const dependencies = fixedDependencies();
    const store = openIdentityStore(path, dependencies).unwrap();
    const winner = openIdentityStore(path, dependencies).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const parent = store
      .registerConversation(registration(station.id, 'parent'))
      .unwrap().conversation;
    const restore = competeForNativeKey(
      store.databaseConnection(),
      () => {
        winner
          .registerConversation(
            registration(station.id, 'fork-native', { parentId: parent.id })
          )
          .unwrap();
      },
      true
    );

    try {
      const raced = store.forkConversation({
        ...registration(station.id, 'fork-native', { alias: 'racer' }),
        parentId: parent.id,
      });
      expect(raced.isErr()).toBe(true);
      if (raced.isErr()) {
        expect(raced.error).toBeInstanceOf(ConflictError);
        expect(raced.error.message).toBe(
          'Fork requires a new native conversation'
        );
      }
      const aliasCount = store
        .databaseConnection()
        .query<{ count: number }, [string]>(
          'SELECT count(*) AS count FROM aliases WHERE alias_norm = ?'
        )
        .get('racer');
      expect(aliasCount?.count).toBe(0);
    } finally {
      restore();
      winner.close();
      store.close();
    }
  });
});
