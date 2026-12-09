import { afterEach, describe, expect, test } from 'bun:test';
import { statSync } from 'node:fs';

import { z } from 'zod';

import {
  actorEnvironment,
  authorize,
  cleanMessagingProcessDirectories,
  factSchema,
  messageSchema,
  recipientNativeId,
  register,
  resultFor,
  runCli,
  runMcp,
  senderNativeId,
  stationSchema,
  temporaryDatabase,
  toolCallResultSchema,
} from './messaging-process-fixture.js';
import { openIdentityStore } from '../src/store/identity/store.js';

afterEach(() => {
  cleanMessagingProcessDirectories();
});

describe('messaging through real CLI and MCP processes', () => {
  test('preserves admission, actor provenance, authority, and surface boundaries', async () => {
    const database = temporaryDatabase();
    const station = stationSchema.parse(
      runCli(database, ['station', 'ensure'])
    );
    const senderId = register(
      database,
      station.id,
      'sender',
      senderNativeId,
      'codex'
    );
    const recipientId = register(
      database,
      station.id,
      'recipient',
      recipientNativeId,
      'claude'
    );
    expect(
      authorize(database, station.id, senderId, senderNativeId, 'codex', 0)
    ).toBe(1);
    const recipientGeneration = authorize(
      database,
      station.id,
      recipientId,
      recipientNativeId,
      'claude',
      0
    );
    expect(recipientGeneration).toBe(1);

    const sendArguments = [
      'message',
      'send',
      '--actor-id',
      senderId,
      '--operator-reference',
      'test:send:operator',
      '--recipient-reference',
      'recipient',
      '--body',
      'Can you review this?',
      '--idempotency-key',
      'process-admission-1',
    ];
    const firstSend = z
      .object({ message: messageSchema })
      .parse(runCli(database, sendArguments));
    const repeatedSend = z
      .object({ message: messageSchema })
      .parse(runCli(database, sendArguments));
    expect(repeatedSend.message.id).toBe(firstSend.message.id);
    expect(firstSend.message).toMatchObject({
      body: 'Can you review this?',
      recipientActorId: recipientId,
      replyTo: null,
      senderActorId: senderId,
    });
    const inbox = z
      .object({ messages: z.array(messageSchema) })
      .parse(
        runCli(database, [
          'inbox',
          'list',
          '--actor-id',
          recipientId,
          '--operator-reference',
          'test:list:operator',
        ])
      );
    expect(inbox.messages.map((message) => message.id)).toEqual([
      firstSend.message.id,
    ]);

    const environment = actorEnvironment(recipientId, recipientGeneration);
    // Wait for ACK to finish before submitting the reply so the ledger
    // assertion reflects the test's intended order, not MCP scheduling.
    const ackResponses = await runMcp(
      database,
      'bin/mcp-actor.ts',
      [
        {
          arguments: { messageId: firstSend.message.id },
          name: 'dispatch_next_message_ack',
        },
      ],
      environment
    );
    const actorAck = toolCallResultSchema.parse(resultFor(ackResponses, 3));
    expect(actorAck.isError).not.toBe(true);

    const actorResponses = await runMcp(
      database,
      'bin/mcp-actor.ts',
      [
        {
          arguments: {
            body: 'Reviewed and approved.',
            idempotencyKey: 'process-reply-1',
            messageId: firstSend.message.id,
          },
          name: 'dispatch_next_message_reply',
        },
        {
          arguments: {},
          name: 'dispatch_next_agent_authorize',
        },
        {
          arguments: { attemptId: 'not-visible', result: 'unknown' },
          name: 'dispatch_next_attempt_reconcile',
        },
      ],
      environment
    );
    const actorTools = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(resultFor(actorResponses, 2));
    expect(actorTools.tools.map((tool) => tool.name).toSorted()).toEqual([
      'dispatch_next_inbox_list',
      'dispatch_next_message_ack',
      'dispatch_next_message_read',
      'dispatch_next_message_reply',
      'dispatch_next_message_send',
      'dispatch_next_message_show',
    ]);
    const actorReply = toolCallResultSchema.parse(resultFor(actorResponses, 3));
    expect(actorReply.isError).not.toBe(true);
    const reply = z
      .object({ message: messageSchema })
      .parse(actorReply.structuredContent);
    expect(reply.message).toMatchObject({
      recipientActorId: senderId,
      replyTo: firstSend.message.id,
      senderActorId: recipientId,
    });
    for (const hiddenResultId of [4, 5]) {
      const hidden = toolCallResultSchema.parse(
        resultFor(actorResponses, hiddenResultId)
      );
      expect(hidden.isError).toBe(true);
      expect(hidden.content[0]?.text).toContain('Unknown tool');
    }

    const shownBeforeStale = z
      .object({ facts: z.array(factSchema), message: messageSchema })
      .parse(
        runCli(database, [
          'message',
          'show',
          '--actor-id',
          senderId,
          '--operator-reference',
          'test:show:operator',
          '--message-id',
          firstSend.message.id,
        ])
      );
    const expectedNativeReference = `actor-mcp:${recipientId}:claude:${recipientNativeId}:generation:1`;
    expect(
      shownBeforeStale.facts.map((fact) => ({
        actorId: fact.actorId,
        factType: fact.factType,
        kind: fact.provenance.kind,
        reference: fact.provenance.reference,
      }))
    ).toEqual([
      {
        actorId: recipientId,
        factType: 'ack',
        kind: 'native_tool',
        reference: expectedNativeReference,
      },
      {
        actorId: recipientId,
        factType: 'reply',
        kind: 'native_tool',
        reference: expectedNativeReference,
      },
    ]);
    expect(
      shownBeforeStale.facts.some(
        (fact) => fact.provenance.kind === 'provider_evidence'
      )
    ).toBe(false);
    const attempts = z
      .object({ attempts: z.array(z.unknown()) })
      .parse(
        runCli(database, [
          'message',
          'attempts',
          '--actor-id',
          senderId,
          '--operator-reference',
          'test:attempts:operator',
          '--message-id',
          firstSend.message.id,
        ])
      );
    expect(attempts.attempts).toEqual([]);

    expect(
      authorize(
        database,
        station.id,
        recipientId,
        recipientNativeId,
        'claude',
        recipientGeneration,
        ['--rex-block-id', 'replacement-block']
      )
    ).toBe(2);
    const staleResponses = await runMcp(
      database,
      'bin/mcp-actor.ts',
      [
        {
          arguments: { messageId: firstSend.message.id },
          name: 'dispatch_next_message_read',
        },
      ],
      actorEnvironment(recipientId, recipientGeneration)
    );
    const staleRead = toolCallResultSchema.parse(resultFor(staleResponses, 3));
    expect(staleRead.isError).toBe(true);
    expect(staleRead.content[0]?.text).toContain(
      'Actor binding is stale or unauthorized'
    );
    const shownAfterStale = z
      .object({ facts: z.array(factSchema) })
      .parse(
        runCli(database, [
          'message',
          'show',
          '--actor-id',
          senderId,
          '--operator-reference',
          'test:show-after-stale:operator',
          '--message-id',
          firstSend.message.id,
        ])
      );
    expect(shownAfterStale.facts).toEqual(shownBeforeStale.facts);

    const normalResponses = await runMcp(database, 'bin/mcp.ts', [
      {
        arguments: {
          body: 'must not execute',
          idempotencyKey: 'hidden-send',
          recipientReference: 'recipient',
        },
        name: 'dispatch_next_message_send',
      },
    ]);
    const normalTools = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(resultFor(normalResponses, 2));
    expect(normalTools.tools.map((tool) => tool.name)).toEqual([
      'dispatch_next_system_status',
      'dispatch_next_agent_list',
      'dispatch_next_agent_show',
      'dispatch_next_event_list',
    ]);
    const hiddenSend = toolCallResultSchema.parse(
      resultFor(normalResponses, 3)
    );
    expect(hiddenSend.isError).toBe(true);
    expect(hiddenSend.content[0]?.text).toContain('Unknown tool');

    runCli(database, ['agent', 'show', '--id', senderId]);
    const reopened = openIdentityStore(database).unwrap();
    expect(reopened.health().unwrap()).toEqual({ status: 'healthy' });
    expect(
      reopened
        .databaseConnection()
        .query<{ version: number }, []>(
          'SELECT version FROM schema_migrations ORDER BY version'
        )
        .all()
        .map((row) => row.version)
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    reopened.close();
    expect(statSync(database).mode % 0o1000).toBe(0o600);
  });
});
