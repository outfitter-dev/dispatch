import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError, run } from '@ontrails/core';

import { app } from '../src/app.js';
import { ProviderArchiveRegistry } from '../src/providers/archive.js';
import type {
  ProviderArchiveOutcome,
  ProviderArchiveRequest,
} from '../src/providers/archive.js';
import { reconcileProviderArchives } from '../src/runtime/conversation-archive.js';
import { openIdentityDatabase } from '../src/store/identity/database.js';
import { createIdentityId } from '../src/store/identity/ids.js';
import { PROVIDER_SYNC_MIGRATION_VERSION } from '../src/store/identity/provider-sync-migration.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { agentArchiveOutputSchema } from '../src/trails/agent-archive.js';
import { operatorPermit } from './operator-permit-fixture.js';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

type Action = ProviderArchiveRequest['action'];

/** A provider whose next call of one kind can be held just before it writes. */
const createProvider = () => {
  const requests: ProviderArchiveRequest[] = [];
  const failures = new Map<Action, string>();
  const held = new Map<Action, () => void>();
  const gates = new Map<Action, Promise<null>>();
  let archived = false;
  return {
    actions: () => requests.map((request) => request.action),
    fail: (action: Action, error: string) => failures.set(action, error),
    /** Holds the next call; resolves `reached` once it is about to write. */
    hold: (action: Action) => {
      const gate = Promise.withResolvers<null>();
      const reached = Promise.withResolvers<null>();
      gates.set(action, gate.promise);
      held.set(action, () => reached.resolve(null));
      return {
        reached: reached.promise,
        release: () => gate.resolve(null),
      };
    },
    isArchived: () => archived,
    registry: new ProviderArchiveRegistry([
      {
        provider: 'codex',
        sync: async (request): Promise<ProviderArchiveOutcome> => {
          const { action } = request;
          requests.push(request);
          const gate = gates.get(action);
          if (gate !== undefined) {
            gates.delete(action);
            held.get(action)?.();
            await gate;
          }
          const error = failures.get(action);
          if (error !== undefined) {
            return { error, status: 'failed' };
          }
          archived = action === 'archive';
          return { status: 'synced' };
        },
      },
    ]),
    requests,
  };
};

/**
 * Two connections to one database, standing in for two CLI processes, and one
 * provider they share.
 */
const setup = () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-archive-race-'));
  cleanups.push(() => rmSync(directory, { force: true, recursive: true }));
  let now = Date.parse('2026-12-26T12:00:00.000Z');
  const open = () => {
    const store = openIdentityStore(join(directory, 'identity.db'), {
      clock: () => new Date(now).toISOString(),
      idGenerator: createIdentityId,
    }).unwrap();
    cleanups.push(() => store.close());
    return store;
  };
  const first = open();
  const second = open();
  const provider = createProvider();
  const host = first.ensureHost({ name: 'Studio' }).unwrap();
  const { id } = first
    .registerConversation({
      alias: 'worker',
      hostId: host.id,
      nativeConversationId: 'native-worker',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  const command =
    (identity: typeof first) =>
    (action: Action, input: Record<string, unknown> = {}) =>
      run(
        app,
        `agent.${action}`,
        { id, ...input },
        {
          ctx: { permit: operatorPermit },
          resources: {
            'provider.archive': provider.registry,
            'store.identity': identity,
          },
        }
      );
  const runFirst = command(first);
  const runSecond = command(second);
  return {
    advance: (ms: number) => {
      now += ms;
    },
    id,
    inFirst: runFirst,
    inSecond: async (action: Action, input: Record<string, unknown> = {}) => {
      const result = await runSecond(action, input);
      return agentArchiveOutputSchema.parse(result.unwrap());
    },
    provider,
    reconcile: () =>
      reconcileProviderArchives(
        second,
        { env: {}, registry: provider.registry },
        host.id
      ),
    second,
    stored: () => second.getConversationArchive(id).unwrap(),
  };
};

describe('archive and unarchive from two processes', () => {
  test('an unarchive that completes while an archive is held wins in the provider too', async () => {
    const context = setup();
    const hold = context.provider.hold('archive');
    const archiving = context.inFirst('archive');
    await hold.reached;

    const restored = await context.inSecond('unarchive');
    expect(restored).toMatchObject({
      archivedAt: null,
      changed: true,
      providerArchive: { status: 'pending' },
    });
    hold.release();
    const archived = await archiving;

    expect(context.stored().archivedAt).toBeNull();
    expect(context.provider.isArchived()).toBe(false);
    // The archive repairs its own late write; nothing restores twice.
    expect(context.provider.actions()).toEqual(['archive', 'unarchive']);
    expect(archived.isErr() && archived.error).toBeInstanceOf(ConflictError);
    expect(archived.isErr() && archived.error.message).toContain(
      'its provider copy was restored'
    );
  });

  test('an archive that completes while an unarchive is held wins in the provider too', async () => {
    const context = setup();
    await context.inSecond('archive');
    const hold = context.provider.hold('unarchive');
    const restoring = context.inFirst('unarchive');
    await hold.reached;

    const archived = await context.inSecond('archive');
    expect(archived).toMatchObject({
      changed: true,
      providerArchive: { status: 'pending' },
    });
    expect(context.stored().providerArchive?.status).toBe('pending');
    hold.release();
    const restored = await restoring;

    expect(context.provider.isArchived()).toBe(true);
    expect(context.stored().archivedAt).not.toBeNull();
    expect(context.stored().providerArchive?.status).toBe('synced');
    expect(agentArchiveOutputSchema.parse(restored.unwrap())).toMatchObject({
      archivedAt: context.stored().archivedAt,
      providerArchive: { status: 'synced' },
    });
  });

  test('an archive started while an overtaken archive restores the provider wins', async () => {
    const context = setup();
    const archiveHold = context.provider.hold('archive');
    const restoreHold = context.provider.hold('unarchive');
    const archiving = context.inFirst('archive');
    await archiveHold.reached;
    await context.inSecond('unarchive');
    archiveHold.release();
    await restoreHold.reached;

    await context.inSecond('archive', { force: true });
    restoreHold.release();
    const archived = await archiving;

    expect(archived.isOk()).toBe(true);
    expect(context.provider.isArchived()).toBe(true);
    expect(context.stored().providerArchive?.status).toBe('synced');
    expect(context.provider.actions()).toEqual([
      'archive',
      'unarchive',
      'archive',
    ]);
    // The first command makes the call with the options of the newer one.
    expect(context.provider.requests.at(-1)?.force).toBe(true);
  });

  test('an archive without provider sync after an overtaken restore is reported as archived', async () => {
    const context = setup();
    const archiveHold = context.provider.hold('archive');
    const restoreHold = context.provider.hold('unarchive');
    const archiving = context.inFirst('archive');
    await archiveHold.reached;
    await context.inSecond('unarchive');
    archiveHold.release();
    await restoreHold.reached;

    await context.inSecond('archive', { syncProvider: false });
    restoreHold.release();
    const archived = await archiving;

    expect(archived.isOk()).toBe(true);
    expect(context.stored().archivedAt).not.toBeNull();
    expect(context.provider.actions()).toEqual(['archive', 'unarchive']);
  });

  test('an unarchive without provider sync leaves the provider alone', async () => {
    const context = setup();
    const hold = context.provider.hold('archive');
    const archiving = context.inFirst('archive');
    await hold.reached;
    await context.inSecond('unarchive', { syncProvider: false });
    hold.release();
    const archived = await archiving;

    expect(archived.isErr() && archived.error).toBeInstanceOf(ConflictError);
    expect(context.provider.actions()).toEqual(['archive']);
    expect(context.stored()).toMatchObject({
      archivedAt: null,
      providerArchive: null,
    });
  });

  test('an archive without provider sync stays unsynced after a late restore', async () => {
    const context = setup();
    const hold = context.provider.hold('unarchive');
    const restoring = context.inFirst('unarchive');
    await hold.reached;
    await context.inSecond('archive', { syncProvider: false });
    hold.release();
    const restored = await restoring;

    expect(restored.isOk()).toBe(true);
    expect(context.provider.actions()).toEqual(['unarchive']);
    expect(context.stored().archivedAt).not.toBeNull();
    expect(context.stored().providerArchive).toBeNull();
  });

  test('reports a restore that failed after an unarchive overtook the archive', async () => {
    const context = setup();
    context.provider.fail('unarchive', 'codex unarchive timed out');
    const hold = context.provider.hold('archive');
    const archiving = context.inFirst('archive');
    await hold.reached;
    await context.inSecond('unarchive');
    hold.release();
    const archived = await archiving;

    expect(archived.isErr() && archived.error.message).toContain(
      'could not be restored (codex unarchive timed out)'
    );
  });

  test('reconcile counts a failed restore', async () => {
    const context = setup();
    context.provider.fail('archive', 'busy');
    await context.inSecond('archive');
    context.provider.fail('unarchive', 'still busy');
    const hold = context.provider.hold('archive');
    const reconciling = context.reconcile();
    await hold.reached;
    await context.inSecond('unarchive');
    hold.release();

    expect(await reconciling).toMatchObject({ checked: 1, failed: 1 });
  });
});

describe('provider sync leases', () => {
  const pastLease = 31_000;

  test('a process that dies during its call leaves a pending archive to retry', async () => {
    const context = setup();
    // Never released, like a process killed before it could record anything.
    const hold = context.provider.hold('archive');
    void context.inFirst('archive');
    await hold.reached;

    expect(context.stored().providerArchive?.status).toBe('pending');
    expect(await context.reconcile()).toMatchObject({ checked: 1, pending: 1 });
    expect(context.provider.requests).toHaveLength(1);

    context.advance(pastLease);
    expect(await context.reconcile()).toMatchObject({ checked: 1, synced: 1 });
    expect(context.provider.isArchived()).toBe(true);
    expect(context.stored().providerArchive?.status).toBe('synced');
  });

  test('a restore that outlives its lease repairs the archive it undid', async () => {
    const context = setup();
    await context.inSecond('archive');
    const hold = context.provider.hold('unarchive');
    const restoring = context.inFirst('unarchive');
    await hold.reached;
    context.advance(pastLease);

    const archived = await context.inSecond('archive');
    expect(archived.providerArchive?.status).toBe('synced');
    hold.release();
    await restoring;

    expect(context.provider.isArchived()).toBe(true);
    expect(context.stored().providerArchive?.status).toBe('synced');
    expect(context.provider.actions().slice(1)).toEqual([
      'unarchive',
      'archive',
      'archive',
    ]);
  });

  test('a repair that is cut off leaves the archive to retry', async () => {
    const context = setup();
    await context.inSecond('archive');
    const restore = context.provider.hold('unarchive');
    void context.inFirst('unarchive');
    await restore.reached;
    context.advance(pastLease);
    await context.inSecond('archive');
    expect(context.stored().providerArchive?.status).toBe('synced');

    // The late restore lands, and its process dies before the repair writes.
    const repair = context.provider.hold('archive');
    restore.release();
    await repair.reached;
    expect(context.provider.isArchived()).toBe(false);
    expect(context.stored().providerArchive?.status).toBe('pending');

    context.advance(pastLease);
    expect(await context.reconcile()).toMatchObject({ checked: 1, synced: 1 });
    expect(context.provider.isArchived()).toBe(true);
  });

  test('a retry keeps the force of the archive that was cut off', async () => {
    const context = setup();
    const hold = context.provider.hold('archive');
    void context.inFirst('archive', { force: true });
    await hold.reached;
    context.advance(pastLease);
    await context.reconcile();

    expect(context.provider.requests.map(({ force }) => force)).toEqual([
      true,
      true,
    ]);
  });

  test('a new or settled archive does not inherit force', async () => {
    const context = setup();
    context.provider.fail('archive', 'busy');
    await context.inSecond('archive', { force: true });
    await context.reconcile();
    const hold = context.provider.hold('archive');
    void context.inFirst('archive', { force: true });
    await hold.reached;
    context.advance(pastLease);
    await context.inSecond('unarchive', { syncProvider: false });
    await context.inSecond('archive');

    expect(context.provider.requests.map(({ force }) => force)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  test('a call that outlives its lease does not overwrite the newer outcome', async () => {
    const context = setup();
    const hold = context.provider.hold('archive');
    const archiving = context.inFirst('archive');
    await hold.reached;
    context.advance(pastLease);
    await context.inSecond('archive');
    context.provider.fail('archive', 'too late');
    hold.release();
    await archiving;

    expect(context.stored().providerArchive?.status).toBe('synced');
  });
});

test('adds the lease table to a version 10 database and keeps its archives', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-archive-race-'));
  cleanups.push(() => rmSync(directory, { force: true, recursive: true }));
  const path = join(directory, 'identity.db');
  const seeded = openIdentityStore(path).unwrap();
  const host = seeded.ensureHost({ name: 'Studio' }).unwrap();
  const { id } = seeded
    .registerConversation({
      alias: 'worker',
      hostId: host.id,
      nativeConversationId: 'native-worker',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  seeded.archiveConversation({ conversationId: id }).unwrap();
  seeded
    .recordProviderArchiveSync({
      conversationId: id,
      outcome: { error: 'busy', status: 'failed' },
    })
    .unwrap();
  const database = seeded.databaseConnection();
  database.run('DROP TABLE provider_archive_syncs');
  database.run('DELETE FROM schema_migrations WHERE version = ?', [
    PROVIDER_SYNC_MIGRATION_VERSION,
  ]);
  seeded.close();

  openIdentityDatabase(path).unwrap().close();
  const reopened = openIdentityStore(path).unwrap();
  cleanups.push(() => reopened.close());
  const provider = createProvider();
  expect(
    await reconcileProviderArchives(
      reopened,
      { env: {}, registry: provider.registry },
      host.id
    )
  ).toMatchObject({ checked: 1, synced: 1 });
});
