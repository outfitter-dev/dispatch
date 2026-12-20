import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError, run, ValidationError } from '@ontrails/core';
import type { Result } from '@ontrails/core';

import { app } from '../src/app.js';
import { cursorRecoveryMessage } from '../src/inspection/cursor.js';
import { InspectionReader } from '../src/inspection/reader.js';
import {
  agentListOutputSchema,
  agentShowOutputSchema,
} from '../src/inspection/schemas.js';
import { ProviderArchiveRegistry } from '../src/providers/archive.js';
import type {
  ProviderArchiveAdapter,
  ProviderArchiveRequest,
} from '../src/providers/archive.js';
import {
  ARCHIVE_MIGRATION_VERSION,
  migrateConversationArchive,
} from '../src/store/identity/archive-migration.js';
import { sanitizeProviderArchiveError } from '../src/store/identity/archive.js';
import { openIdentityDatabase } from '../src/store/identity/database.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
  ProviderArchiveOutcome,
} from '../src/store/identity/types.js';
import { agentArchiveOutputSchema } from '../src/trails/agent-archive.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { operatorPermit } from './operator-permit-fixture.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-archive-'));
  directories.push(directory);
  return join(directory, 'dispatch.sqlite');
};

const errorOf = <TValue, TError>(result: Result<TValue, TError>): TError => {
  expect(result.isErr()).toBe(true);
  if (result.isOk()) {
    throw new Error('Expected an error result');
  }
  return result.error;
};

const dependencies = (): IdentityStoreDependencies => {
  const ids: Record<IdentityIdKind, string[]> = {
    ho: ['ho_00000000000000000000000001'],
    rs: [
      'rs_00000000000000000000000001',
      'rs_00000000000000000000000002',
      'rs_00000000000000000000000003',
    ],
  };
  return {
    clock: () => '2026-12-18T21:00:00.000Z',
    idGenerator: (kind) => {
      const id = ids[kind].shift();
      if (id === undefined) {
        throw new Error(`No ${kind} test ID remains`);
      }
      return id;
    },
  };
};

const recordingAdapter = (
  outcomes: ProviderArchiveOutcome[]
): ProviderArchiveAdapter & { requests: ProviderArchiveRequest[] } => {
  const requests: ProviderArchiveRequest[] = [];
  return {
    provider: 'codex',
    requests,
    sync: (request) => {
      requests.push(request);
      const outcome = outcomes.shift();
      return Promise.resolve(outcome ?? { status: 'synced' });
    },
  };
};

const setup = (
  registry: ProviderArchiveRegistry = new ProviderArchiveRegistry()
) => {
  const identity = openIdentityStore(
    temporaryDatabase(),
    dependencies()
  ).unwrap();
  const host = identity.ensureHost({ name: 'Studio' }).unwrap();
  const register = (alias: string, provider: 'claude' | 'codex' = 'codex') =>
    identity
      .registerConversation({
        alias,
        hostId: host.id,
        nativeConversationId: `native-${alias}`,
        profileKey: 'default',
        provider,
      })
      .unwrap().conversation;
  const sender = register('sender');
  const finished = register('finished');
  const live = register('live', 'claude');
  identity
    .bindRuntime({
      authority: 'manage',
      conversationId: live.id,
      expectedGeneration: 0,
      hostId: host.id,
      nativeConversationId: 'native-live',
      profileKey: 'default',
      provider: 'claude',
      rexBlockId: 'block-live',
    })
    .unwrap();
  const options = {
    ctx: { permit: operatorPermit },
    resources: { 'provider.archive': registry, 'store.identity': identity },
  };
  const list = async (input: Record<string, unknown> = {}) => {
    const listed = await run(app, 'agent.list', input, options);
    return agentListOutputSchema.parse(listed.unwrap());
  };
  const call = async (trailId: string, input: Record<string, unknown>) => {
    const result = await run(app, trailId, input, options);
    return agentArchiveOutputSchema.parse(result.unwrap());
  };
  return { call, finished, host, identity, list, live, options, sender };
};

describe('archive migration', () => {
  test('adds archive columns over a version 9 database without moving rowids', () => {
    const path = temporaryDatabase();
    const seeded = openIdentityStore(path, dependencies()).unwrap();
    const host = seeded.ensureHost({ name: 'Studio' }).unwrap();
    for (const alias of ['one', 'two']) {
      seeded
        .registerConversation({
          alias,
          hostId: host.id,
          nativeConversationId: `native-${alias}`,
          profileKey: 'default',
          provider: 'codex',
        })
        .unwrap();
    }
    const database = seeded.databaseConnection();
    database.run('DROP INDEX conversations_archived_at');
    database.run('DROP INDEX conversations_provider_archive_pending');
    for (const column of [
      'archived_at',
      'archive_reason',
      'provider_archive_status',
      'provider_archive_synced_at',
      'provider_archive_error',
    ]) {
      database.run(`ALTER TABLE conversations DROP COLUMN ${column}`);
    }
    database.run('DELETE FROM schema_migrations WHERE version = ?', [
      ARCHIVE_MIGRATION_VERSION,
    ]);
    const rowidsBefore = database
      .query<{ id: string; rowid: number }, []>(
        'SELECT rowid, id FROM conversations ORDER BY rowid'
      )
      .all();
    seeded.close();

    const reopened = openIdentityDatabase(path).unwrap();
    try {
      const columns = reopened
        .query<{ name: string }, []>('PRAGMA table_info(conversations)')
        .all()
        .map((column) => column.name);
      expect(columns).toEqual(
        expect.arrayContaining([
          'archived_at',
          'archive_reason',
          'provider_archive_status',
          'provider_archive_synced_at',
          'provider_archive_error',
        ])
      );
      expect(
        reopened
          .query<{ id: string; rowid: number }, []>(
            'SELECT rowid, id FROM conversations ORDER BY rowid'
          )
          .all()
      ).toEqual(rowidsBefore);
      expect(reopened.query('PRAGMA foreign_key_check').all()).toEqual([]);
      const indexes = reopened
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'conversations'"
        )
        .all()
        .map((index) => index.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          'conversations_archived_at',
          'conversations_provider_archive_pending',
        ])
      );
      expect(() => migrateConversationArchive(reopened)).not.toThrow();
      expect(() =>
        reopened.run(
          "UPDATE conversations SET provider_archive_status = 'bogus'"
        )
      ).toThrow();
    } finally {
      reopened.close();
    }
  });
});

describe('archive store', () => {
  test('keeps the first archive and clears state on unarchive', () => {
    const { finished, identity } = setup();
    const first = identity
      .archiveConversation({ conversationId: finished.id, reason: ' done ' })
      .unwrap();
    expect(first).toEqual({
      archive: {
        archiveReason: 'done',
        archivedAt: '2026-12-18T21:00:00.000Z',
        providerArchive: null,
      },
      changed: true,
    });
    expect(
      identity
        .archiveConversation({ conversationId: finished.id, reason: 'again' })
        .unwrap()
    ).toEqual({ ...first, changed: false });
    expect(identity.isConversationArchived(finished.id)).toBe(true);
    expect(
      errorOf(
        identity.archiveConversation({
          conversationId: finished.id,
          reason: 'x'.repeat(257),
        })
      )
    ).toBeInstanceOf(ValidationError);
    expect(identity.unarchiveConversation(finished.id).unwrap()).toEqual({
      archive: { archiveReason: null, archivedAt: null, providerArchive: null },
      changed: true,
    });
    expect(identity.unarchiveConversation(finished.id).unwrap().changed).toBe(
      false
    );
    expect(
      errorOf(
        identity.recordProviderArchiveSync({
          conversationId: finished.id,
          outcome: { status: 'synced' },
        })
      )
    ).toBeInstanceOf(ConflictError);
  });

  test('sanitizes provider errors before storing them', () => {
    expect(
      sanitizeProviderArchiveError(
        'auth failed: token=abc123 Bearer eyJhbGciOi.eyJzdWIi.c2lnbmF0dXJl\n\nretry'
      )
    ).toBe('auth failed: [redacted] [redacted] retry');
    expect(
      sanitizeProviderArchiveError('401: Authorization: Bearer abc123secret')
    ).toBe('401: [redacted]');
    expect(sanitizeProviderArchiveError('x'.repeat(600))).toHaveLength(512);
  });
});

describe('agent.archive and agent.unarchive', () => {
  test('hides an archived agent from default listings but keeps it readable', async () => {
    const context = setup();
    const archived = await run(
      app,
      'agent.archive',
      { id: context.finished.id, reason: 'shipped' },
      context.options
    );
    expect(agentArchiveOutputSchema.parse(archived.unwrap())).toEqual({
      archiveReason: 'shipped',
      archivedAt: '2026-12-18T21:00:00.000Z',
      changed: true,
      id: context.finished.id,
      providerArchive: {
        error: 'No codex archive adapter is registered',
        status: 'unsupported',
        syncedAt: null,
      },
    });

    const visible = await context.list();
    expect(visible.agents.map((agent) => agent.id)).toEqual([
      context.sender.id,
      context.live.id,
    ]);
    const all = await context.list({ includeArchived: true });
    expect(all.agents.map((agent) => agent.id)).toEqual([
      context.sender.id,
      context.finished.id,
      context.live.id,
    ]);
    expect(all.agents[1]).toMatchObject({
      archiveReason: 'shipped',
      archivedAt: '2026-12-18T21:00:00.000Z',
    });
    const shownResult = await run(
      app,
      'agent.show',
      { id: context.finished.id },
      context.options
    );
    const shown = agentShowOutputSchema.parse(shownResult.unwrap());
    expect(shown.agent).toMatchObject({
      archiveReason: 'shipped',
      archivedAt: '2026-12-18T21:00:00.000Z',
      providerArchive: { status: 'unsupported' },
    });
    expect(visible.agents[0]).toMatchObject({
      archiveReason: null,
      archivedAt: null,
      providerArchive: null,
    });

    const again = await run(
      app,
      'agent.archive',
      { id: context.finished.id },
      context.options
    );
    expect(agentArchiveOutputSchema.parse(again.unwrap()).changed).toBe(false);

    const restored = await run(
      app,
      'agent.unarchive',
      { id: context.finished.id },
      context.options
    );
    expect(agentArchiveOutputSchema.parse(restored.unwrap())).toMatchObject({
      archivedAt: null,
      changed: true,
    });
    const restoredAgain = await run(
      app,
      'agent.unarchive',
      { id: context.finished.id },
      context.options
    );
    expect(agentArchiveOutputSchema.parse(restoredAgain.unwrap()).changed).toBe(
      false
    );
    const relisted = await context.list();
    expect(relisted.agents).toHaveLength(3);
  });

  test('refuses an agent with a live binding unless forced', async () => {
    const context = setup();
    const refused = await run(
      app,
      'agent.archive',
      { id: context.live.id },
      context.options
    );
    expect(errorOf(refused)).toBeInstanceOf(ConflictError);
    expect(context.identity.isConversationArchived(context.live.id)).toBe(
      false
    );
    const forced = await run(
      app,
      'agent.archive',
      { force: true, id: context.live.id },
      context.options
    );
    expect(agentArchiveOutputSchema.parse(forced.unwrap()).changed).toBe(true);
    const again = await run(
      app,
      'agent.archive',
      { id: context.live.id },
      context.options
    );
    expect(agentArchiveOutputSchema.parse(again.unwrap()).changed).toBe(false);
  });

  test('retries a pending provider archive and stops once synced', async () => {
    const adapter = recordingAdapter([
      { error: 'provider offline token=hunter2', status: 'failed' },
      { status: 'synced' },
    ]);
    const context = setup(new ProviderArchiveRegistry([adapter]));
    const first = await context.call('agent.archive', {
      id: context.finished.id,
    });
    expect(first.providerArchive).toEqual({
      error: 'provider offline [redacted]',
      status: 'failed',
      syncedAt: null,
    });
    expect(adapter.requests[0]).toEqual({
      action: 'archive',
      conversationId: context.finished.id,
      force: false,
      hostId: context.host.id,
      localHost: true,
      nativeKeys: [
        { nativeConversationId: 'native-finished', profileKey: 'default' },
      ],
      provider: 'codex',
    });
    const retried = await context.call('agent.archive', {
      id: context.finished.id,
    });
    expect(retried).toMatchObject({
      changed: true,
      providerArchive: {
        error: null,
        status: 'synced',
        syncedAt: '2026-12-18T21:00:00.000Z',
      },
    });
    const settled = await context.call('agent.archive', {
      id: context.finished.id,
    });
    expect(settled.changed).toBe(false);
    expect(adapter.requests).toHaveLength(2);
  });

  test('retries an unsupported provider archive once an adapter exists', async () => {
    const before = setup();
    const first = await before.call('agent.archive', {
      id: before.finished.id,
    });
    expect(first.providerArchive?.status).toBe('unsupported');

    const adapter = recordingAdapter([{ status: 'synced' }]);
    const after = await run(
      app,
      'agent.archive',
      { id: before.finished.id },
      {
        ctx: { permit: operatorPermit },
        resources: {
          'provider.archive': new ProviderArchiveRegistry([adapter]),
          'store.identity': before.identity,
        },
      }
    );
    expect(agentArchiveOutputSchema.parse(after.unwrap())).toMatchObject({
      changed: true,
      providerArchive: { status: 'synced' },
    });
    expect(adapter.requests).toHaveLength(1);
  });

  test('retries a native restore even when Dispatch has nothing to restore', async () => {
    const adapter = recordingAdapter([
      { status: 'synced' },
      { error: 'Codex executable is unavailable', status: 'failed' },
      { status: 'synced' },
    ]);
    const context = setup(new ProviderArchiveRegistry([adapter]));
    await context.call('agent.archive', { id: context.finished.id });

    const failed = await context.call('agent.unarchive', {
      id: context.finished.id,
    });
    expect(failed).toMatchObject({
      archivedAt: null,
      changed: true,
      providerArchive: {
        error: 'Codex executable is unavailable',
        status: 'failed',
        syncedAt: null,
      },
    });

    const retried = await context.call('agent.unarchive', {
      id: context.finished.id,
    });
    expect(retried).toMatchObject({
      changed: false,
      providerArchive: { error: null, status: 'synced' },
    });
    expect(adapter.requests.map((request) => request.action)).toEqual([
      'archive',
      'unarchive',
      'unarchive',
    ]);
  });

  test('leaves a newer archive pending when a restore finishes after it', async () => {
    let concurrentArchive: (() => void) | null = null;
    const adapter: ProviderArchiveAdapter = {
      provider: 'codex',
      sync: (request) => {
        // Another process archives the agent, and records its provider
        // archive as synced, while this restore is still in flight.
        if (request.action === 'unarchive') {
          concurrentArchive?.();
        }
        return Promise.resolve({ status: 'synced' });
      },
    };
    const context = setup(new ProviderArchiveRegistry([adapter]));
    await context.call('agent.archive', { id: context.finished.id });
    concurrentArchive = () => {
      context.identity
        .archiveConversation({ conversationId: context.finished.id })
        .unwrap();
      context.identity
        .recordProviderArchiveSync({
          conversationId: context.finished.id,
          outcome: { status: 'synced' },
        })
        .unwrap();
    };
    await context.call('agent.unarchive', { id: context.finished.id });

    const shown = await context.call('agent.archive', {
      id: context.finished.id,
      syncProvider: false,
    });
    expect(shown.archivedAt).not.toBeNull();
    expect(shown.providerArchive).toMatchObject({ status: 'pending' });
  });

  test('tells the provider when the agent lives on another host', async () => {
    const adapter = recordingAdapter([]);
    const context = setup(new ProviderArchiveRegistry([adapter]));
    const other = context.identity
      .ensureHost({ id: 'ho_00000000000000000000000099', name: 'Laptop' })
      .unwrap();
    const result = await run(
      app,
      'agent.archive',
      { id: context.finished.id },
      {
        ...context.options,
        ctx: { env: { DISPATCH_HOST_ID: other.id }, permit: operatorPermit },
      }
    );
    expect(result.isOk()).toBe(true);
    expect(adapter.requests[0]?.localHost).toBe(false);
  });

  test('passes null localHost when multiple hosts exist without configuration and retries once configured', async () => {
    const adapter = recordingAdapter([
      {
        reason: 'Local host could not be determined',
        status: 'pending',
      },
      { status: 'synced' },
    ]);
    const context = setup(new ProviderArchiveRegistry([adapter]));
    context.identity
      .ensureHost({ id: 'ho_00000000000000000000000099', name: 'Laptop' })
      .unwrap();
    const first = await run(
      app,
      'agent.archive',
      { id: context.finished.id },
      { ...context.options, ctx: { env: {}, permit: operatorPermit } }
    );
    expect(agentArchiveOutputSchema.parse(first.unwrap())).toMatchObject({
      changed: true,
      providerArchive: { status: 'pending' },
    });
    expect(adapter.requests[0]?.localHost).toBeNull();

    const retried = await run(
      app,
      'agent.archive',
      { id: context.finished.id },
      {
        ...context.options,
        ctx: {
          env: { DISPATCH_HOST_ID: context.host.id },
          permit: operatorPermit,
        },
      }
    );
    expect(agentArchiveOutputSchema.parse(retried.unwrap())).toMatchObject({
      changed: true,
      providerArchive: { status: 'synced' },
    });
    expect(adapter.requests[1]?.localHost).toBe(true);
  });

  test('skips provider sync when asked', async () => {
    const adapter = recordingAdapter([]);
    const context = setup(new ProviderArchiveRegistry([adapter]));
    const archived = await context.call('agent.archive', {
      id: context.finished.id,
      syncProvider: false,
    });
    expect(archived.providerArchive).toBeNull();
    expect(adapter.requests).toHaveLength(0);
  });
});

describe('archive filtering', () => {
  test('rejects a cursor reused with a different includeArchived value', async () => {
    const context = setup();
    const page = await context.list({ limit: 1 });
    expect(page.nextCursor).not.toBeNull();
    const reused = await run(
      app,
      'agent.list',
      { cursor: page.nextCursor, includeArchived: true, limit: 1 },
      context.options
    );
    const error = errorOf(reused);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toBe(cursorRecoveryMessage);
  });

  test('keeps archived agents out of the dashboard inventory', () => {
    const context = setup();
    context.identity
      .archiveConversation({ conversationId: context.finished.id })
      .unwrap();
    const observations = new ObservationStore(context.identity, {
      clock: () => '2026-12-18T21:00:00.000Z',
      staleAfterMs: 60_000,
    });
    const reader = new InspectionReader(context.identity, observations);
    const ids = reader
      .listDashboardAgents({ limit: 10 })
      .unwrap()
      .map((agent) => agent.id);
    expect(ids).not.toContain(context.finished.id);
    expect(ids).toContain(context.sender.id);
  });
});

describe('messaging guard', () => {
  test('refuses new messages and deliveries to an archived recipient', () => {
    const context = setup();
    const inbox = createInboxStore(context.identity).unwrap();
    const queued = inbox
      .send({
        activation: 'request_delivery',
        body: 'Before archive',
        hostId: context.host.id,
        idempotencyKey: 'before-archive',
        recipientProvider: 'claude',
        recipientReference: 'live',
        senderActorId: context.sender.id,
      })
      .unwrap();
    context.identity
      .archiveConversation({ conversationId: context.live.id })
      .unwrap();
    expect(
      errorOf(
        inbox.send({
          body: 'After archive',
          hostId: context.host.id,
          idempotencyKey: 'after-archive',
          recipientProvider: 'claude',
          recipientReference: 'live',
          senderActorId: context.sender.id,
        })
      )
    ).toBeInstanceOf(ConflictError);
    expect(
      errorOf(
        inbox.reserveAttempt({
          idempotencyKey: 'attempt-archived',
          messageId: queued.id,
          scope: 'delivery-worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
  });

  test('refuses to submit an attempt reserved before the recipient was archived', () => {
    const context = setup();
    const inbox = createInboxStore(context.identity).unwrap();
    const queued = inbox
      .send({
        activation: 'request_delivery',
        body: 'Reserved before archive',
        hostId: context.host.id,
        idempotencyKey: 'reserved-before-archive',
        recipientProvider: 'claude',
        recipientReference: 'live',
        senderActorId: context.sender.id,
      })
      .unwrap();
    const attempt = inbox
      .reserveAttempt({
        idempotencyKey: 'attempt-before-archive',
        messageId: queued.id,
        scope: 'delivery-worker',
      })
      .unwrap();
    context.identity
      .archiveConversation({ conversationId: context.live.id })
      .unwrap();
    expect(errorOf(inbox.beginSubmission(attempt.id))).toBeInstanceOf(
      ConflictError
    );
    expect(inbox.getAttempt(attempt.id).unwrap().status).toBe('reserved');
  });
});
