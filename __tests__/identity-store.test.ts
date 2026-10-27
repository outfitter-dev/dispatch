import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AlreadyExistsError,
  AmbiguousError,
  ConflictError,
  NotFoundError,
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
  rs: [
    'rs_00000000000000000000000001',
    'rs_00000000000000000000000002',
    'rs_00000000000000000000000003',
  ],
  st: ['st_00000000000000000000000001'],
});

const registerInput = (
  stationId: string,
  overrides: Partial<RegisterConversationInput> = {}
): RegisterConversationInput => ({
  nativeConversationId: 'native-1',
  profileKey: 'default',
  provider: 'codex',
  stationId,
  ...overrides,
});

const forkInput = (
  stationId: string,
  parentId: string,
  nativeConversationId: string
): RegisterConversationInput & { parentId: string } => ({
  nativeConversationId,
  parentId,
  profileKey: 'default',
  provider: 'codex',
  stationId,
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

    const station = store.ensureStation({ name: 'Studio' });
    expect(station.isOk()).toBe(true);
    if (station.isErr()) {
      return;
    }
    expect(station.value.id).toMatch(/^st_[0-9a-hjkmnp-tv-z]{26}$/);

    const first = store.registerConversation({
      alias: 'reviewer',
      nativeConversationId: 'native-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.value.id,
    });
    expect(first.isOk()).toBe(true);
    if (first.isErr()) {
      return;
    }
    expect(first.value.created).toBe(true);
    expect(first.value.conversation.id).toMatch(/^rs_[0-9a-hjkmnp-tv-z]{26}$/);

    const resumed = store.registerConversation({
      alias: 'reviewer',
      nativeConversationId: 'native-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.value.id,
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
    const station = opened.ensureStation({ name: 'Studio' }).unwrap();
    const codexOne = opened
      .registerConversation(
        registerInput(station.id, {
          alias: 'reviewer',
          nativeConversationId: '1',
        })
      )
      .unwrap().conversation;
    opened
      .registerConversation(
        registerInput(station.id, { nativeConversationId: '2' })
      )
      .unwrap();
    const claude = opened
      .registerConversation(
        registerInput(station.id, {
          alias: 'reviewer',
          nativeConversationId: '3',
          provider: 'claude',
        })
      )
      .unwrap().conversation;

    expect(
      opened
        .resolveConversation({
          reference: codexOne.id,
          stationId: station.id,
        })
        .unwrap()
    ).toEqual(codexOne);
    expect(
      opened
        .resolveConversation({
          reference: 'rs_123456789abd',
          stationId: station.id,
        })
        .unwrap()
    ).toEqual(claude);
    const ambiguousPrefix = opened.resolveConversation({
      reference: 'rs_123456789abc',
      stationId: station.id,
    });
    expect(ambiguousPrefix.isErr()).toBe(true);
    if (ambiguousPrefix.isErr()) {
      expect(ambiguousPrefix.error).toBeInstanceOf(AmbiguousError);
    }
    const tooShort = opened.resolveConversation({
      reference: 'rs_123456789ab',
      stationId: station.id,
    });
    expect(tooShort.isErr()).toBe(true);
    if (tooShort.isErr()) {
      expect(tooShort.error).toBeInstanceOf(ValidationError);
    }
    const ambiguousAlias = opened.resolveConversation({
      reference: '@reviewer',
      stationId: station.id,
    });
    expect(ambiguousAlias.isErr()).toBe(true);
    if (ambiguousAlias.isErr()) {
      expect(ambiguousAlias.error).toBeInstanceOf(AmbiguousError);
    }
    expect(
      opened
        .resolveConversation({
          provider: 'codex',
          reference: '@Reviewer',
          stationId: station.id,
        })
        .unwrap()
    ).toEqual(codexOne);
    opened.close();
  });

  test('resolves a unique native conversation id within its station', () => {
    const ids = defaultIds();
    ids.rs.push(
      'rs_00000000000000000000000004',
      'rs_00000000000000000000000005',
      'rs_00000000000000000000000006',
      'rs_00000000000000000000000007',
      'rs_00000000000000000000000008'
    );
    ids.st.push('st_00000000000000000000000002');
    const store = openIdentityStore(
      temporaryDatabase(),
      dependencies(ids)
    ).unwrap();
    const studio = store.ensureStation({ name: 'Studio' }).unwrap();
    const mini = store.ensureStation({ name: 'Mini' }).unwrap();
    const nativeId = '1456f31e-6d8b-4d41-a956-968dfb2ae000';
    const recipient = store
      .registerConversation(
        registerInput(studio.id, {
          alias: 'recipient',
          nativeConversationId: nativeId,
          provider: 'claude',
        })
      )
      .unwrap().conversation;
    const spaced = store
      .registerConversation(
        registerInput(studio.id, {
          nativeConversationId: 'native session',
          profileKey: 'work',
        })
      )
      .unwrap().conversation;
    const codex = store
      .registerConversation(
        registerInput(studio.id, {
          nativeConversationId: 'shared-native',
          profileKey: 'default',
        })
      )
      .unwrap().conversation;
    const claude = store
      .registerConversation(
        registerInput(studio.id, {
          nativeConversationId: 'shared-native',
          profileKey: 'other',
          provider: 'claude',
        })
      )
      .unwrap().conversation;
    store
      .registerConversation(
        registerInput(studio.id, { nativeConversationId: 'profile-native' })
      )
      .unwrap();
    store
      .registerConversation(
        registerInput(studio.id, {
          nativeConversationId: 'profile-native',
          profileKey: 'work',
        })
      )
      .unwrap();

    expect(
      store
        .resolveConversation({ reference: nativeId, stationId: studio.id })
        .unwrap()
    ).toEqual(recipient);
    expect(
      store
        .resolveConversation({
          reference: ' native session ',
          stationId: studio.id,
        })
        .unwrap()
    ).toEqual(spaced);
    const ambiguousNative = store.resolveConversation({
      reference: 'shared-native',
      stationId: studio.id,
    });
    expect(ambiguousNative.isErr()).toBe(true);
    if (ambiguousNative.isErr()) {
      expect(ambiguousNative.error).toBeInstanceOf(AmbiguousError);
    }
    expect(
      store
        .resolveConversation({
          provider: 'codex',
          reference: 'shared-native',
          stationId: studio.id,
        })
        .unwrap()
    ).toEqual(codex);
    expect(
      store
        .resolveConversation({
          provider: 'claude',
          reference: 'shared-native',
          stationId: studio.id,
        })
        .unwrap()
    ).toEqual(claude);
    const ambiguousProfile = store.resolveConversation({
      provider: 'codex',
      reference: 'profile-native',
      stationId: studio.id,
    });
    expect(ambiguousProfile.isErr()).toBe(true);
    if (ambiguousProfile.isErr()) {
      expect(ambiguousProfile.error).toBeInstanceOf(AmbiguousError);
    }
    const otherStation = store.resolveConversation({
      reference: nativeId,
      stationId: mini.id,
    });
    expect(otherStation.isErr()).toBe(true);
    if (otherStation.isErr()) {
      expect(otherStation.error).toBeInstanceOf(NotFoundError);
    }
    const invalid = store.resolveConversation({
      reference: 'not valid!',
      stationId: studio.id,
    });
    expect(invalid.isErr()).toBe(true);
    if (invalid.isErr()) {
      expect(invalid.error).toBeInstanceOf(ValidationError);
    }
    expect(
      store
        .resolveConversation({ reference: 'recipient', stationId: studio.id })
        .unwrap()
    ).toEqual(recipient);
    store.close();
  });

  test('keeps alias collisions atomic and never retargets an alias', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      dependencies(defaultIds())
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const first = store
      .registerConversation(
        registerInput(station.id, {
          alias: 'builder',
          nativeConversationId: '1',
        })
      )
      .unwrap().conversation;
    const conflict = store.registerConversation(
      registerInput(station.id, { alias: 'Builder', nativeConversationId: '2' })
    );
    expect(conflict.isErr()).toBe(true);
    if (conflict.isErr()) {
      expect(conflict.error).toBeInstanceOf(AlreadyExistsError);
    }
    expect(store.listConversations().unwrap()).toEqual([first]);
    const retried = store.registerConversation(
      registerInput(station.id, { nativeConversationId: '2' })
    );
    expect(retried.isOk()).toBe(true);
    store.close();
  });

  test('creates explicit fork lineage and rejects native key reuse', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      dependencies(defaultIds())
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const parent = store
      .registerConversation(registerInput(station.id))
      .unwrap().conversation;
    const fork = store
      .forkConversation(forkInput(station.id, parent.id, 'native-fork'))
      .unwrap();
    expect(fork.id).not.toBe(parent.id);
    expect(fork.parentId).toBe(parent.id);
    const reused = store.forkConversation(
      forkInput(station.id, parent.id, 'native-fork')
    );
    expect(reused.isErr()).toBe(true);
    if (reused.isErr()) {
      expect(reused.error).toBeInstanceOf(ConflictError);
    }
    const reconciled = store
      .registerConversation(forkInput(station.id, parent.id, 'native-fork'))
      .unwrap();
    expect(reconciled).toEqual({ conversation: fork, created: false });
    store.close();
  });

  test('fences stale runtime generations and defaults discovery to observe authority', () => {
    const store = openIdentityStore(
      temporaryDatabase(),
      dependencies(defaultIds())
    ).unwrap();
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const { conversation } = store
      .registerConversation(registerInput(station.id))
      .unwrap();
    const base: RuntimeBindingInput = {
      conversationId: conversation.id,
      expectedGeneration: 0,
      nativeConversationId: 'native-1',
      processPid: 10,
      profileKey: 'default',
      provider: 'codex',
      rexBlockId: 'block-1',
      stationId: station.id,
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
    const station = store.ensureStation({ name: 'Studio' }).unwrap();
    const { conversation } = store
      .registerConversation(registerInput(station.id))
      .unwrap();
    const input: RuntimeBindingInput = {
      authority: 'manage',
      conversationId: conversation.id,
      expectedGeneration: 0,
      nativeConversationId: 'native-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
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
    const station = firstStore.ensureStation({ name: 'Studio' }).unwrap();
    const { conversation } = firstStore
      .registerConversation(registerInput(station.id, { alias: 'persistent' }))
      .unwrap();
    firstStore
      .bindRuntime({
        conversationId: conversation.id,
        expectedGeneration: 0,
        nativeConversationId: 'native-1',
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'block-1',
        stationId: station.id,
      })
      .unwrap();
    firstStore.close();

    const reopened = openIdentityStore(path, dependencies(ids)).unwrap();
    expect(
      reopened
        .resolveConversation({
          provider: 'codex',
          reference: 'persistent',
          stationId: station.id,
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
    const station = firstStore.ensureStation({ name: 'Studio' }).unwrap();
    const secondStore = openIdentityStore(path, dependencies(idsTwo)).unwrap();
    const first = firstStore
      .registerConversation(registerInput(station.id))
      .unwrap().conversation;
    const repeated = secondStore
      .registerConversation(registerInput(station.id))
      .unwrap();
    expect(repeated).toEqual({ conversation: first, created: false });
    secondStore.close();
    firstStore.close();
  });
});
