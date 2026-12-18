import { afterEach, expect, test } from 'bun:test';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { createManagedActorMcpBoundary } from '../src/mcp-actor.js';
import { ACTOR_MCP_CONTEXT_KEY } from '../src/messaging/context.js';
import { migrateCodexStarts } from '../src/runtime/codex-start.js';
import { buildActorMcpCodexArgs } from '../src/runtime/rex-codex-start.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import {
  cleanMessagingProcessDirectories,
  resultFor,
  runMcp,
  temporaryDatabase,
} from './messaging-process-fixture.js';

afterEach(cleanMessagingProcessDirectories);

test('managed stdio MCP initializes and lists tools before native session registration', async () => {
  const response = await runMcp(temporaryDatabase(), 'bin/mcp-actor.ts', [], {
    DISPATCH_NEXT_LAUNCH_TOKEN: 'not-yet-registered',
  });
  expect(resultFor(response, 2)).toMatchObject({ tools: expect.any(Array) });
});

test('managed MCP forwards its launch token through Codex environment filtering', () => {
  expect(buildActorMcpCodexArgs('/actor.ts')).toContain(
    'mcp_servers.dispatch_next.env_vars=["DISPATCH_NEXT_LAUNCH_TOKEN"]'
  );
});

test('managed MCP discovery starts before actor readiness and resolves each tool context', async () => {
  const identity = openIdentityStore(':memory:').unwrap();
  try {
    migrateCodexStarts(identity.databaseConnection());
    const boundary = createManagedActorMcpBoundary(
      { DISPATCH_NEXT_LAUNCH_TOKEN: 'pending' },
      identity,
      0
    );
    expect(boundary.include).toContain('inbox.list');
    const pending = await boundary.createContext();
    expect(pending.extensions?.[ACTOR_MCP_CONTEXT_KEY]).toBeUndefined();
    const host = identity.ensureHost({ name: 'test' }).unwrap();
    identity.databaseConnection().run(
      `INSERT INTO managed_codex_starts
       (host_id,idempotency_key,launch_token,mode,placement,intent,native_session_id,
        generation,readiness,created_at)
       VALUES (?, 'test', 'pending', 'interactive', 'detached', '{}', 'native', 1, 'ready', 'now')`,
      [host.id]
    );
    // Missing canonical registration must continue to deny authority.
    const incomplete = await boundary.createContext();
    expect(incomplete.extensions?.[ACTOR_MCP_CONTEXT_KEY]).toBeUndefined();
    const registered = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
    identity
      .databaseConnection()
      .run(
        `UPDATE managed_codex_starts SET canonical_conversation_id = ?, native_session_id = ?`,
        [
          registered.canonicalConversationId,
          '018f1f04-95d1-7b31-b90f-fdfb913ad801',
        ]
      );
    const ready = await boundary.createContext();
    expect(ready.extensions?.[ACTOR_MCP_CONTEXT_KEY]).toMatchObject({
      actorId: registered.canonicalConversationId,
      generation: 1,
    });
    identity
      .databaseConnection()
      .run(`UPDATE managed_codex_starts SET readiness = 'timed_out'`);
    const stale = await boundary.createContext();
    expect(stale.extensions?.[ACTOR_MCP_CONTEXT_KEY]).toBeUndefined();
  } finally {
    identity.close();
  }
});

test('managed stdio calls resolve a ready actor after initialization', async () => {
  const database = temporaryDatabase();
  const identity = openIdentityStore(database).unwrap();
  const host = identity.ensureHost({ name: 'test' }).unwrap();
  const registered = registerAgent(identity, {
    hostId: host.id,
    nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad802',
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  authorizeAgent(identity, {
    canonicalConversationId: registered.canonicalConversationId,
    confirm: true,
    expectedGeneration:
      identity.currentBinding(registered.canonicalConversationId).unwrap()
        ?.generation ?? 0,
    hostId: host.id,
    nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad802',
    operatorReference: 'managed-mcp-process-test',
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  migrateCodexStarts(identity.databaseConnection());
  identity.databaseConnection().run(
    `INSERT INTO managed_codex_starts
     (host_id,idempotency_key,launch_token,mode,placement,intent,native_session_id,
      canonical_conversation_id,generation,readiness,created_at)
     VALUES (?, 'process', 'ready-token', 'interactive', 'detached', '{}', ?, ?, 1, 'ready', 'now')`,
    [
      host.id,
      '018f1f04-95d1-7b31-b90f-fdfb913ad802',
      registered.canonicalConversationId,
    ]
  );
  identity.close();
  const response = await runMcp(
    database,
    'bin/mcp-actor.ts',
    [
      {
        arguments: {},
        name: 'dispatch_next_inbox_list',
      },
    ],
    { DISPATCH_NEXT_LAUNCH_TOKEN: 'ready-token' }
  );
  expect(resultFor(response, 3)).toMatchObject({
    structuredContent: { messages: [], nextCursor: null },
  });
});
