import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AmbiguousError,
  ConflictError,
  NotFoundError,
  run,
  ValidationError,
} from '@ontrails/core';

import { app } from '../src/app.js';
import {
  agentListOutputSchema,
  agentShowOutputSchema,
} from '../src/inspection/schemas.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type { IdentityStore } from '../src/store/identity/store.js';
import type { Provider } from '../src/store/identity/types.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { createDashboardDataSource } from '../src/tui/data-source.js';
import { operatorPermit } from './operator-permit-fixture.js';

let dbPath = '';
let directory = '';
let identity: IdentityStore;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dispatch-addressing-'));
  dbPath = join(directory, 'dispatch.db');
  identity = openIdentityStore(dbPath).unwrap();
});

afterEach(() => {
  identity.close();
  rmSync(directory, { force: true, recursive: true });
});

const hostNamed = (name: string): string =>
  identity.ensureHost({ name }).unwrap().id;

const enroll = (hostId: string, provider: Provider, alias?: string): string => {
  const { conversation } = identity
    .registerConversation({
      alias,
      hostId,
      nativeConversationId: crypto.randomUUID(),
      profileKey: 'default',
      provider,
    })
    .unwrap();
  return conversation.id;
};

const resolve = (reference: string, hostId?: string) =>
  identity
    .resolveConversation({ hostId, reference })
    .map((conversation) => conversation.id);

const errorOf = (reference: string, hostId?: string): unknown =>
  resolve(reference, hostId).match({ err: (error) => error, ok: () => null });

const options = () => ({
  ctx: { permit: operatorPermit },
  resources: { 'store.identity': identity },
});

describe('host-qualified agent references', () => {
  test('find the agent on the named host, whichever host asks', () => {
    const mini = hostNamed('Mini');
    const studio = hostNamed('Studio');
    const onMini = enroll(mini, 'codex', 'reviewer');
    const onStudio = enroll(studio, 'codex', 'reviewer');

    expect(resolve('mini/reviewer', studio).unwrap()).toBe(onMini);
    expect(resolve('@MINI/Reviewer', studio).unwrap()).toBe(onMini);
    expect(resolve('studio/codex/reviewer', mini).unwrap()).toBe(onStudio);
    expect(resolve('reviewer', studio).unwrap()).toBe(onStudio);
  });

  test('are ambiguous until they name what tells the agents apart', () => {
    const mini = hostNamed('mini');
    const studio = hostNamed('studio');
    const codex = enroll(mini, 'codex', 'reviewer');
    const claude = enroll(mini, 'claude', 'reviewer');
    enroll(studio, 'codex', 'reviewer');

    expect(errorOf('reviewer')).toBeInstanceOf(AmbiguousError);
    expect(errorOf('mini/reviewer')).toBeInstanceOf(AmbiguousError);
    expect(errorOf('codex/reviewer')).toBeInstanceOf(AmbiguousError);
    expect(resolve('mini/codex/reviewer').unwrap()).toBe(codex);
    expect(resolve('mini/claude/reviewer').unwrap()).toBe(claude);
  });

  test('fail when the host is unknown, missing or has no such agent', () => {
    const mini = hostNamed('mini');
    const studio = hostNamed('studio');
    enroll(mini, 'codex', 'reviewer');

    expect(errorOf('laptop/reviewer', mini)).toBeInstanceOf(NotFoundError);
    expect(errorOf('studio/reviewer', mini)).toBeInstanceOf(NotFoundError);
    expect(errorOf('/reviewer', studio)).toBeInstanceOf(ValidationError);
    expect(errorOf('mini/', studio)).toBeInstanceOf(ValidationError);
    expect(errorOf('mini/rs_reviewer')).toBeInstanceOf(ValidationError);
  });
});

describe('displayed addresses', () => {
  const names = [
    'Mini',
    'rack/two',
    'codex',
    'rack/claude',
    'rs_host',
    '@elsewhere',
    '@codex',
  ];

  test.each(names)('read back as the same agent on host %s', (name) => {
    const hostId = hostNamed(name);
    const elsewhere = hostNamed('elsewhere');
    enroll(elsewhere, 'codex', 'reviewer');
    const agents = [
      enroll(hostId, 'codex', 'reviewer'),
      enroll(hostId, 'claude', 'reviewer'),
      enroll(hostId, 'codex', 'Builder'),
    ];
    for (const id of agents) {
      const [named] = identity.addresses(id, 20);
      expect(resolve(named?.address ?? '').unwrap()).toBe(id);
    }
  });

  test('name the provider only when providers share the alias', () => {
    const mini = hostNamed('Mini');
    const shared = enroll(mini, 'codex', 'reviewer');
    enroll(mini, 'claude', 'reviewer');
    const alone = enroll(mini, 'claude', 'Builder');

    expect(identity.addresses(shared, 20)).toEqual([
      { address: 'Mini/codex/reviewer', alias: 'reviewer' },
    ]);
    expect(identity.addresses(alone, 20)).toEqual([
      { address: 'Mini/Builder', alias: 'Builder' },
    ]);
  });

  test('put the newest alias first', () => {
    const id = enroll(hostNamed('mini'), 'codex', 'first');
    identity.assignAlias({ alias: 'second', conversationId: id }).unwrap();

    expect(identity.addresses(id, 20).map(({ alias }) => alias)).toEqual([
      'second',
      'first',
    ]);
    expect(identity.addresses(id, 1)).toHaveLength(1);
  });
});

describe('surfaces', () => {
  test('list agents of every host by address, and read them by it', async () => {
    const onMini = enroll(hostNamed('mini'), 'codex', 'reviewer');
    const onStudio = enroll(hostNamed('studio'), 'codex', 'reviewer');
    const unnamed = enroll(hostNamed('studio'), 'claude');

    const listed = await run(app, 'agent.list', {}, options());
    const { agents } = agentListOutputSchema.parse(listed.unwrap());
    expect(
      new Map(
        agents.map(({ addresses, hostName, id }) => [
          id,
          [hostName, addresses[0]?.address],
        ])
      )
    ).toEqual(
      new Map([
        [onMini, ['mini', 'mini/reviewer']],
        [onStudio, ['studio', 'studio/reviewer']],
        [unnamed, ['studio', undefined]],
      ])
    );

    const shown = await run(
      app,
      'agent.show',
      { id: 'mini/reviewer' },
      options()
    );
    expect(agentShowOutputSchema.parse(shown.unwrap()).agent.id).toBe(onMini);
    const events = await run(
      app,
      'event.list',
      { agentId: 'studio/reviewer' },
      options()
    );
    expect(events.isOk()).toBe(true);
    const waited = await run(
      app,
      'event.wait',
      { agentId: 'mini/reviewer', timeoutMs: 10, until: ['unknown'] },
      options()
    );
    expect(waited.unwrap()).toMatchObject({
      target: { conversationId: onMini },
    });
  });

  test('do not take an alias where an agent would be changed', async () => {
    enroll(hostNamed('mini'), 'codex', 'reviewer');
    const archived = await run(
      app,
      'agent.archive',
      { id: 'mini/reviewer' },
      options()
    );
    expect(archived.isErr()).toBe(true);
    expect(
      archived.match({ err: (error) => error, ok: () => null })
    ).toBeInstanceOf(ValidationError);
  });

  test('admit a message by address on the sender host only', () => {
    const mini = hostNamed('mini');
    const studio = hostNamed('studio');
    const senderActorId = enroll(mini, 'codex', 'sender');
    const recipient = enroll(mini, 'claude', 'reviewer');
    enroll(studio, 'claude', 'reviewer');
    const inbox = createInboxStore(identity).unwrap();
    const send = (recipientReference: string) =>
      inbox.send({
        body: 'Please review',
        hostId: mini,
        idempotencyKey: recipientReference,
        recipientReference,
        senderActorId,
      });

    expect(send('mini/reviewer').unwrap().recipientActorId).toBe(recipient);
    expect(
      send('studio/reviewer').match({ err: (error) => error, ok: () => null })
    ).toBeInstanceOf(ConflictError);
  });

  test('label dashboard agents by address', () => {
    enroll(hostNamed('mini'), 'codex', 'reviewer');
    enroll(hostNamed('studio'), 'codex', 'reviewer');
    const source = createDashboardDataSource({ dbPath });
    try {
      expect(
        source
          .loadSnapshot()
          .agents.map(({ label }) => label)
          .toSorted()
      ).toEqual(['mini/reviewer', 'studio/reviewer']);
    } finally {
      source.close();
    }
  });

  test('keep the alias in a dashboard label when the host name is long', () => {
    enroll(hostNamed('a-very-long-host-name-in-a-rack'), 'codex', 'reviewer');
    const source = createDashboardDataSource({ dbPath });
    try {
      expect(source.loadSnapshot().agents[0]?.label).toBe(
        'a-very-long-host-na…/reviewer'
      );
    } finally {
      source.close();
    }
  });
});
