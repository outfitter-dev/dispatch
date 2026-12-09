import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AlreadyExistsError,
  AmbiguousError,
  ConflictError,
  ValidationError,
} from '@ontrails/core';

import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
  RegisterConversationInput,
  RuntimeBindingInput,
} from '../src/store/identity/types.js';

const directories: string[] = [];

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-identity-'));
  directories.push(directory);
  return join(directory, 'identity.sqlite');
};

const dependencies = (
  ids: Readonly<Record<IdentityIdKind, string[]>>
): IdentityStoreDependencies => ({
  clock: () => '2026-10-26T21:00:00.000Z',
  idGenerator: (kind) => {
    const id = ids[kind].shift();
    if (id === undefined) {
      throw new Error(`No ${kind} test identity remains`);
    }
    return id;
  },
});

const defaultIds = (): Record<IdentityIdKind, string[]> => ({
  ho: ['ho_00000000000000000000000001'],
  rs: [
    'rs_00000000000000000000000001',
    'rs_00000000000000000000000002',
    'rs_00000000000000000000000003',
  ],
});

const registerInput = (
  hostId: string,
  overrides: Partial<RegisterConversationInput> = {}
): RegisterConversationInput => ({
  hostId,
  nativeConversationId: 'native-1',
  profileKey: 'default',
  provider: 'codex',
  ...overrides,
});

const forkInput = (
  hostId: string,
  parentId: string,
  nativeConversationId: string
): RegisterConversationInput & { parentId: string } => ({
  hostId,
  nativeConversationId,
  parentId,
  profileKey: 'default',
  provider: 'codex',
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('identity store', () => {
  test('preserves a logical conversation when the same native session registers again', () => {
    const opened = openIdentityStore(
      temporaryDatabase(),
      dependencies(defaultIds())
    );
    expect(opened.isOk()).toBe(true);
    if (opened.isErr()) {
      return;
    }
    const store = opened.value;

    const host = store.ensureHost({ name: 'Studio' });
    expect(host.isOk()).toBe(true);
    if (host.isErr()) {
      return;
    }
    expect(host.value.id).toMatch(/^ho_[0-9a-hjkmnp-tv-z]{26}$/);

    const first = store.registerConversation({
      alias: 'reviewer',
      hostId: host.value.id,
      nativeConversationId: 'native-1',
      profileKey: 'default',
      provider: 'codex',
    });
    expect(first.isOk()).toBe(true);
    if (first.isErr()) {
      return;
    }
    expect(first.value.created).toBe(true);
    expect(first.value.conversation.id).toMatch(/^rs_[0-9a-hjkmnp-tv-z]{26}$/);

    const resumed = store.registerConversation({
      alias: 'reviewer',
      hostId: host.value.id,
      nativeConversationId: 'native-1',
      profileKey: 'default',
      provider: 'codex',
    });
    expect(resumed.isOk()).toBe(true);
    if (resumed.isErr()) {
      return;
    }
    expect(resumed.value).toEqual({
      conversation: first.value.conversation,
      created: false,
    });
    expect(store.listConversations().unwrap()).toEqual([
      first.value.conversation,
    ]);
    store.close();
  });

  test('resolves full IDs, unique prefixes, and scoped aliases without guessing', () => {
    const ids = defaultIds();
    ids.rs = [
      'rs_123456789abc00000000000001',
      'rs_123456789abc00000000000002',
      'rs_123456789abd00000000000003',
    ];
    const opened = openIdentityStore(
      temporaryDatabase(),
      dependencies(ids)
    ).unwrap();
    const host = opened.ensureHost({ name: 'Studio' }).unwrap();
    const codexOne = opened
      .registerConversation(
        registerInput(host.id, {
          alias: 'reviewer',
          nativeConversationId: '1',
        })
      )
      .unwrap().conversation;
    opened
      .registerConversation(
        registerInput(host.id, { nativeConversationId: '2' })
      )
      .unwrap();
    const claude = opened
      .registerConversation(
        registerInput(host.id, {
          alias: 'reviewer',
          nativeConversationId: '3',
          provider: 'claude',
        })
      )
      .unwrap().conversation;

    expect(
      opened
        .resolveConversation({
          hostId: host.id,
          reference: codexOne.id,
        })
        .unwrap()
    ).toEqual(codexOne);
    expect(
      opened
        .resolveConversation({
          hostId: host.id,
          reference: 'rs_123456789abd',
        })
        .unwrap()
    ).toEqual(claude);
    const ambiguousPrefix = opened.resolveConversation({
      hostId: host.id,
      reference: 'rs_123456789abc',
    });
    expect(ambiguousPrefix.isErr()).toBe(true);
    if (ambiguousPrefix.isErr()) {
      expect(ambiguousPrefix.error).toBeInstanceOf(AmbiguousError);
    }
    const tooShort = opened.resolveConversation({
      hostId: host.id,
      reference: 'rs_123456789ab',
    });
    expect(tooShort.isErr()).toBe(true);
    if (tooShort.isErr()) {
      expect(tooShort.error).toBeInstanceOf(ValidationError);
    }
    const ambiguousAlias = opened.resolveConversation({
      hostId: host.id,
      reference: '@reviewer',
    });
    expect(ambiguousAlias.isErr()).toBe(true);
    if (ambiguousAlias.isErr()) {
      expect(ambiguousAlias.error).toBeInstanceOf(AmbiguousError);
    }
    expect(
      opened
        .resolveConversation({
          hostId: host.id,
          provider: 'codex',
          reference: '@Reviewer',
        })
        .unwrap()
    ).toEqual(codexOne);
    opened.close();
  });

  test('keeps alias collisions atomic and never retargets an alias', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      dependencies(defaultIds())
    ).unwrap();
    const host = store.ensureHost({ name: 'Studio' }).unwrap();
    const first = store
      .registerConversation(
        registerInput(host.id, {
          alias: 'builder',
          nativeConversationId: '1',
        })
      )
      .unwrap().conversation;
    const conflict = store.registerConversation(
      registerInput(host.id, { alias: 'Builder', nativeConversationId: '2' })
    );
    expect(conflict.isErr()).toBe(true);
    if (conflict.isErr()) {
      expect(conflict.error).toBeInstanceOf(AlreadyExistsError);
    }
    expect(store.listConversations().unwrap()).toEqual([first]);
    const retried = store.registerConversation(
      registerInput(host.id, { nativeConversationId: '2' })
    );
    expect(retried.isOk()).toBe(true);
    store.close();
  });

  test('creates explicit fork lineage and rejects native key reuse', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      dependencies(defaultIds())
    ).unwrap();
    const host = store.ensureHost({ name: 'Studio' }).unwrap();
    const parent = store
      .registerConversation(registerInput(host.id))
      .unwrap().conversation;
    const fork = store
      .forkConversation(forkInput(host.id, parent.id, 'native-fork'))
      .unwrap();
    expect(fork.id).not.toBe(parent.id);
    expect(fork.parentId).toBe(parent.id);
    const reused = store.forkConversation(
      forkInput(host.id, parent.id, 'native-fork')
    );
    expect(reused.isErr()).toBe(true);
    if (reused.isErr()) {
      expect(reused.error).toBeInstanceOf(ConflictError);
    }
    const reconciled = store
      .registerConversation(forkInput(host.id, parent.id, 'native-fork'))
      .unwrap();
    expect(reconciled).toEqual({ conversation: fork, created: false });
    store.close();
  });

  test('fences stale runtime generations and defaults discovery to observe authority', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      dependencies(defaultIds())
    ).unwrap();
    const host = store.ensureHost({ name: 'Studio' }).unwrap();
    const { conversation } = store
      .registerConversation(registerInput(host.id))
      .unwrap();
    const base: RuntimeBindingInput = {
      conversationId: conversation.id,
      expectedGeneration: 0,
      hostId: host.id,
      nativeConversationId: 'native-1',
      processPid: 10,
      profileKey: 'default',
      provider: 'codex',
      rexBlockId: 'block-1',
    };
    const first = store.bindRuntime(base).unwrap();
    expect(first).toMatchObject({ authority: 'observe', generation: 1 });
    expect(store.bindRuntime(base).unwrap()).toEqual(first);
    expect(
      store.bindRuntime({ ...base, expectedGeneration: 1 }).unwrap()
    ).toEqual(first);
    const stale = store.bindRuntime({
      ...base,
      expectedGeneration: 0,
      rexBlockId: 'block-2',
    });
    expect(stale.isErr()).toBe(true);
    if (stale.isErr()) {
      expect(stale.error).toBeInstanceOf(ConflictError);
    }
    const rebound = store
      .bindRuntime({
        ...base,
        authority: 'manage',
        expectedGeneration: 1,
        rexBlockId: 'block-2',
      })
      .unwrap();
    expect(rebound).toMatchObject({ authority: 'manage', generation: 2 });
    expect(store.currentBinding(conversation.id).unwrap()).toEqual(rebound);
    const history = store.listBindings(conversation.id).unwrap();
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      endedAt: expect.any(String),
      generation: 1,
    });
    expect(history[1]).toEqual(rebound);
    store.close();
  });

  test('renews an identical binding only from the exact current generation', () => {
    let now = '2026-10-01T12:00:00.000Z';
    const store = openIdentityStore(temporaryDatabase(), {
      ...dependencies(defaultIds()),
      clock: () => now,
    }).unwrap();
    const host = store.ensureHost({ name: 'Studio' }).unwrap();
    const { conversation } = store
      .registerConversation(registerInput(host.id))
      .unwrap();
    const input: RuntimeBindingInput = {
      authority: 'manage',
      conversationId: conversation.id,
      expectedGeneration: 0,
      hostId: host.id,
      nativeConversationId: 'native-1',
      profileKey: 'default',
      provider: 'codex',
    };
    const first = store.bindRuntime(input).unwrap();

    now = '2026-10-26T23:00:00.000Z';
    const renewed = store
      .bindRuntime({
        ...input,
        expectedGeneration: first.generation,
        renewGeneration: true,
      })
      .unwrap();
    expect(renewed).toMatchObject({
      boundAt: now,
      generation: first.generation + 1,
    });
    const staleRenewal = store.bindRuntime({
      ...input,
      expectedGeneration: first.generation,
      renewGeneration: true,
    });
    expect(staleRenewal.isErr()).toBe(true);
    if (staleRenewal.isErr()) {
      expect(staleRenewal.error).toBeInstanceOf(ConflictError);
    }
    expect(store.currentBinding(conversation.id).unwrap()).toEqual(renewed);
    store.close();
  });

  test('persists identities and current generations across close and reopen', () => {
    const path = temporaryDatabase();
    const ids = defaultIds();
    const firstStore = openIdentityStore(path, dependencies(ids)).unwrap();
    const host = firstStore.ensureHost({ name: 'Studio' }).unwrap();
    const { conversation } = firstStore
      .registerConversation(registerInput(host.id, { alias: 'persistent' }))
      .unwrap();
    firstStore
      .bindRuntime({
        conversationId: conversation.id,
        expectedGeneration: 0,
        hostId: host.id,
        nativeConversationId: 'native-1',
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'block-1',
      })
      .unwrap();
    firstStore.close();

    const reopened = openIdentityStore(path, dependencies(ids)).unwrap();
    expect(
      reopened
        .resolveConversation({
          hostId: host.id,
          provider: 'codex',
          reference: 'persistent',
        })
        .unwrap()
    ).toEqual(conversation);
    expect(reopened.currentBinding(conversation.id).unwrap()).toMatchObject({
      generation: 1,
      rexBlockId: 'block-1',
    });
    reopened.close();
  });

  test('maps uniqueness races from a second connection to stable identity behavior', () => {
    const path = temporaryDatabase();
    const idsOne = defaultIds();
    const idsTwo = defaultIds();
    idsTwo.rs[0] = 'rs_90000000000000000000000001';
    const firstStore = openIdentityStore(path, dependencies(idsOne)).unwrap();
    const host = firstStore.ensureHost({ name: 'Studio' }).unwrap();
    const secondStore = openIdentityStore(path, dependencies(idsTwo)).unwrap();
    const first = firstStore
      .registerConversation(registerInput(host.id))
      .unwrap().conversation;
    const repeated = secondStore
      .registerConversation(registerInput(host.id))
      .unwrap();
    expect(repeated).toEqual({ conversation: first, created: false });
    secondStore.close();
    firstStore.close();
  });

  test('keeps a raced fork conflict free of alias mutation', () => {
    const path = temporaryDatabase();
    const idsOne = defaultIds();
    const idsTwo = defaultIds();
    idsTwo.rs[0] = 'rs_70000000000000000000000001';
    const firstStore = openIdentityStore(path, dependencies(idsOne)).unwrap();
    const host = firstStore.ensureHost({ name: 'Studio' }).unwrap();
    const parent = firstStore
      .registerConversation(registerInput(host.id))
      .unwrap().conversation;
    const secondStore = openIdentityStore(path, dependencies(idsTwo)).unwrap();
    const racedInput = forkInput(host.id, parent.id, 'native-raced-fork');
    const database = firstStore.databaseConnection();
    const originalQuery = database.query.bind(database);
    let competitor:
      | ReturnType<typeof secondStore.registerConversation>
      | undefined;
    let nativeIdReads = 0;
    let releasedInitialRead = false;
    Object.defineProperty(database, 'query', {
      configurable: true,
      value: (sql: string) => {
        const statement = originalQuery(sql);
        if (!releasedInitialRead && sql.includes('JOIN native_keys n')) {
          const originalGet = statement.get;
          Object.defineProperty(statement, 'get', {
            configurable: true,
            value: (...parameters: unknown[]) => {
              const row = Reflect.apply(originalGet, statement, parameters);
              statement.finalize();
              releasedInitialRead = true;
              return row;
            },
          });
        }
        return statement;
      },
    });
    const forkRequest = { ...racedInput, alias: 'raced-alias' };
    Object.defineProperty(forkRequest, 'nativeConversationId', {
      configurable: true,
      enumerable: true,
      get: () => {
        nativeIdReads += 1;
        if (nativeIdReads === 2) {
          competitor = secondStore.registerConversation(racedInput);
        }
        return racedInput.nativeConversationId;
      },
    });

    const fork = firstStore.forkConversation(forkRequest);
    expect(nativeIdReads).toBeGreaterThanOrEqual(2);
    expect(competitor).toBeDefined();
    expect(competitor?.isOk()).toBe(true);
    const resolvedAlias = firstStore.resolveConversation({
      hostId: host.id,
      provider: 'codex',
      reference: 'raced-alias',
    });

    expect(fork.isErr()).toBe(true);
    if (fork.isErr()) {
      expect(fork.error).toBeInstanceOf(ConflictError);
    }
    expect(resolvedAlias.isErr()).toBe(true);
    secondStore.close();
    firstStore.close();
  });
});
