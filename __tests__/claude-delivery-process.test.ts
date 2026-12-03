import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import {
  authorize,
  cleanMessagingProcessDirectories,
  messageSchema,
  register,
  resultFor,
  runCli,
  runMcp,
  senderNativeId,
  stationSchema,
  temporaryDatabase,
  toolCallResultSchema,
} from './messaging-process-fixture.js';
import { attemptSchema, factSchema } from '../src/messaging/schemas.js';
import { startClaudeChannelBridge } from '../src/providers/claude-channel.js';
import type { ClaudeChannelBridge } from '../src/providers/claude-channel.js';
import type { ClaudeChannelMetadata } from '../src/providers/claude-channel-protocol.js';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const RECIPIENT_NATIVE_ID = '01a17a2d-2548-76f1-911b-2e25786bd7bf';
const UNMANAGED_NATIVE_ID = '01a17a2d-2548-76f1-911b-2e25786bd7c0';
const PROFILE_NATIVE_ID = '01a17a2d-2548-76f1-911b-2e25786bd7c1';
const bridges: ClaudeChannelBridge[] = [];
const directories: string[] = [];

type ProcessResult = Readonly<{
  exitCode: number;
  stderr: string;
  stdout: string;
}>;

const temporarySocket = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-claude-process-'));
  directories.push(directory);
  chmodSync(directory, 0o700);
  return join(directory, 'channel.sock');
};

const runDeliveryCli = async (
  database: string,
  socketPath: string | undefined,
  args: readonly string[]
): Promise<ProcessResult> => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    DISPATCH_NEXT_DB: database,
  };
  if (socketPath === undefined) {
    delete env.DISPATCH_CLAUDE_CHANNEL_SOCKET;
  } else {
    env.DISPATCH_CLAUDE_CHANNEL_SOCKET = socketPath;
  }
  const child = Bun.spawn(['bun', 'bin/cli.ts', ...args], {
    cwd: appRoot,
    env,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stderr, stdout };
};

const sendMessage = (
  database: string,
  senderId: string,
  recipientReference: string,
  key: string,
  activation: 'inbox_only' | 'request_delivery' = 'request_delivery'
) =>
  z
    .object({ message: messageSchema })
    .parse(
      runCli(database, [
        'message',
        'send',
        '--activation',
        activation,
        '--actor-id',
        senderId,
        '--body',
        `Claude delivery request ${key}`,
        '--idempotency-key',
        key,
        '--operator-reference',
        `test:send:${key}`,
        '--recipient-reference',
        recipientReference,
      ])
    ).message;

const deliveryArguments = (
  senderId: string,
  stationId: string,
  messageId: string,
  key: string
) => [
  'message',
  'deliver',
  '--actor-id',
  senderId,
  '--idempotency-key',
  key,
  '--local-station-id',
  stationId,
  '--message-id',
  messageId,
  '--operator-reference',
  `test:deliver:${key}`,
];

const attemptsFor = (database: string, senderId: string, messageId: string) =>
  z
    .object({ attempts: z.array(attemptSchema) })
    .parse(
      runCli(database, [
        'message',
        'attempts',
        '--actor-id',
        senderId,
        '--message-id',
        messageId,
        '--operator-reference',
        `test:attempts:${messageId}`,
      ])
    ).attempts;

const registerWorkProfile = (database: string, stationId: string): string => {
  const registered = z
    .object({ canonicalConversationId: z.string() })
    .parse(
      runCli(database, [
        'agent',
        'register',
        '--alias',
        'work-recipient',
        '--native-session-id',
        PROFILE_NATIVE_ID,
        '--profile-key',
        'work',
        '--provider',
        'claude',
        '--station-id',
        stationId,
      ])
    );
  runCli(database, [
    'agent',
    'authorize',
    '--canonical-conversation-id',
    registered.canonicalConversationId,
    '--confirm',
    '--expected-generation',
    '0',
    '--native-session-id',
    PROFILE_NATIVE_ID,
    '--operator-reference',
    'test:authorize:work-profile',
    '--profile-key',
    'work',
    '--provider',
    'claude',
    '--station-id',
    stationId,
  ]);
  return registered.canonicalConversationId;
};

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    await bridge.stop();
  }
  cleanMessagingProcessDirectories();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('Claude delivery through real processes', () => {
  // The aggregate budget covers sequential CLI and MCP subprocess startups on CI.
  test('preflights before I/O, submits once, and stays hidden from MCP', async () => {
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
      RECIPIENT_NATIVE_ID,
      'claude'
    );
    expect(
      authorize(
        database,
        station.id,
        recipientId,
        RECIPIENT_NATIVE_ID,
        'claude',
        0
      )
    ).toBe(1);

    register(
      database,
      station.id,
      'unmanaged-recipient',
      UNMANAGED_NATIVE_ID,
      'claude'
    );
    const unmanaged = sendMessage(
      database,
      senderId,
      'unmanaged-recipient',
      'unmanaged-message'
    );
    const unsupported = sendMessage(
      database,
      senderId,
      'recipient',
      'inbox-only-message',
      'inbox_only'
    );
    const workRecipientId = registerWorkProfile(database, station.id);
    const wrongProfile = sendMessage(
      database,
      senderId,
      workRecipientId,
      'wrong-profile-message'
    );
    const stale = sendMessage(database, senderId, 'recipient', 'stale-message');
    expect(
      authorize(
        database,
        station.id,
        recipientId,
        RECIPIENT_NATIVE_ID,
        'claude',
        1,
        ['--rex-block-id', 'replacement-block']
      )
    ).toBe(2);

    const socketPath = temporarySocket();
    const notifications: {
      content: string;
      metadata: ClaudeChannelMetadata;
    }[] = [];
    const started = startClaudeChannelBridge({
      authorizeDelivery: () => true,
      isReady: () => true,
      nativeSessionId: RECIPIENT_NATIVE_ID,
      notify: (content, metadata) => {
        notifications.push({ content, metadata });
        return Promise.resolve();
      },
      ownerGeneration: 2,
      ownerId: recipientId,
      socketPath,
    });
    expect(started.isOk()).toBe(true);
    if (started.isErr()) {
      return;
    }
    bridges.push(started.value);

    for (const invalid of [
      { key: 'unmanaged-delivery', message: unmanaged },
      { key: 'unsupported-delivery', message: unsupported },
      { key: 'wrong-profile-delivery', message: wrongProfile },
      { key: 'stale-delivery', message: stale },
    ]) {
      const result = await runDeliveryCli(
        database,
        socketPath,
        deliveryArguments(senderId, station.id, invalid.message.id, invalid.key)
      );
      expect(result.exitCode).not.toBe(0);
      expect(attemptsFor(database, senderId, invalid.message.id)).toEqual([]);
    }
    expect(notifications).toEqual([]);

    const acceptedMessage = sendMessage(
      database,
      senderId,
      'recipient',
      'accepted-message'
    );
    const arguments_ = deliveryArguments(
      senderId,
      station.id,
      acceptedMessage.id,
      'accepted-delivery'
    );
    const missingConfiguration = await runDeliveryCli(
      database,
      undefined,
      arguments_
    );
    expect(missingConfiguration.exitCode).not.toBe(0);
    expect(missingConfiguration.stderr).toContain(
      'Claude delivery requires an absolute channel socket'
    );
    expect(attemptsFor(database, senderId, acceptedMessage.id)).toEqual([]);
    expect(notifications).toEqual([]);

    const first = await runDeliveryCli(database, socketPath, arguments_);
    const duplicate = await runDeliveryCli(database, undefined, arguments_);
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe('');
    expect(duplicate.exitCode).toBe(0);
    const accepted = attemptSchema.parse(JSON.parse(first.stdout));
    expect(JSON.parse(duplicate.stdout)).toEqual(accepted);
    expect(accepted).toMatchObject({
      acceptedReceiptId: `claude-channel:${accepted.id}`,
      messageId: acceptedMessage.id,
      provider: 'claude',
      status: 'accepted_pending',
      targetNativeConversationId: RECIPIENT_NATIVE_ID,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.content).toContain(acceptedMessage.body);
    expect(notifications[0]?.metadata).toMatchObject({
      deliveryId: accepted.id,
      nativeSessionId: RECIPIENT_NATIVE_ID,
      ownerGeneration: 2,
      ownerId: recipientId,
    });
    expect(attemptsFor(database, senderId, acceptedMessage.id)).toEqual([
      accepted,
    ]);

    const shown = z
      .object({ facts: z.array(factSchema) })
      .parse(
        runCli(database, [
          'message',
          'show',
          '--actor-id',
          senderId,
          '--message-id',
          acceptedMessage.id,
          '--operator-reference',
          'test:show:no-ack',
        ])
      );
    expect(shown.facts).toEqual([]);

    const normalResponses = await runMcp(database, 'bin/mcp.ts', [
      { arguments: {}, name: 'dispatch_next_message_deliver' },
    ]);
    const normalTools = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(resultFor(normalResponses, 2));
    expect(normalTools.tools.map((tool) => tool.name)).not.toContain(
      'dispatch_next_message_deliver'
    );
    const normalCall = toolCallResultSchema.parse(
      resultFor(normalResponses, 3)
    );
    expect(normalCall.isError).toBe(true);
    expect(normalCall.content[0]?.text).toContain('Unknown tool');

    const actorResponses = await runMcp(
      database,
      'bin/mcp-actor.ts',
      [{ arguments: {}, name: 'dispatch_next_message_deliver' }],
      {
        DISPATCH_NEXT_ACTOR_GENERATION: '2',
        DISPATCH_NEXT_ACTOR_ID: recipientId,
        DISPATCH_NEXT_ACTOR_NATIVE_ID: RECIPIENT_NATIVE_ID,
        DISPATCH_NEXT_ACTOR_PROFILE: 'default',
        DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
      }
    );
    const actorTools = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(resultFor(actorResponses, 2));
    expect(actorTools.tools.map((tool) => tool.name)).not.toContain(
      'dispatch_next_message_deliver'
    );
    const actorCall = toolCallResultSchema.parse(resultFor(actorResponses, 3));
    expect(actorCall.isError).toBe(true);
    expect(actorCall.content[0]?.text).toContain('Unknown tool');
  }, 15_000);
});
