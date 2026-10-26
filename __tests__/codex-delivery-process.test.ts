import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import { attemptSchema } from '../src/messaging/schemas.js';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const QUEUE_ID = '01a17a2d-7312-71f2-bb72-407e357b67af';
const MISSING_THREAD = '01a17a2d-2548-76f1-911b-2e25786bd7bf';
const RECIPIENT_THREAD = '01a17a2d-2548-76f1-911b-2e25786bd7c0';
const directories: string[] = [];

const fakeCodex = () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-codex-process-'));
  directories.push(directory);
  const counter = join(directory, 'invocations');
  const executable = join(directory, 'codex');
  writeFileSync(
    executable,
    `#!/bin/sh\nprintf x >> "${counter}"\nprintf 'Queued message ${QUEUE_ID} for thread %s.\\n' "$3"\n`,
    { mode: 0o700 }
  );
  chmodSync(executable, 0o700);
  return { counter, executable };
};

const runDeliveryCli = (
  database: string,
  executable: string,
  args: readonly string[]
) =>
  Bun.spawnSync(['bun', 'bin/cli.ts', ...args], {
    cwd: appRoot,
    env: {
      ...process.env,
      DISPATCH_CODEX_PATH: executable,
      DISPATCH_NEXT_DB: database,
    },
    stderr: 'pipe',
    stdout: 'pipe',
    timeout: 10_000,
  });

const sendForDelivery = (
  database: string,
  senderId: string,
  recipientReference: string,
  key: string
) =>
  z
    .object({ message: messageSchema })
    .parse(
      runCli(database, [
        'message',
        'send',
        '--activation',
        'request_delivery',
        '--actor-id',
        senderId,
        '--body',
        `Delivery request ${key}`,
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

afterEach(() => {
  cleanMessagingProcessDirectories();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('Codex delivery through real processes', () => {
  test('fails closed before I/O, submits once, and remains hidden from MCP', async () => {
    const database = temporaryDatabase();
    const fake = fakeCodex();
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

    register(
      database,
      station.id,
      'unmanaged-recipient',
      MISSING_THREAD,
      'codex'
    );
    const unmanaged = sendForDelivery(
      database,
      senderId,
      'unmanaged-recipient',
      'unmanaged-message'
    );
    const unmanagedResult = runDeliveryCli(
      database,
      fake.executable,
      deliveryArguments(
        senderId,
        station.id,
        unmanaged.id,
        'unmanaged-delivery'
      )
    );
    expect(unmanagedResult.success).toBe(false);
    expect(unmanagedResult.stderr.toString()).toContain(
      'Message target is missing, stale, or unmanaged'
    );
    expect(existsSync(fake.counter)).toBe(false);

    const recipientId = register(
      database,
      station.id,
      'recipient',
      RECIPIENT_THREAD,
      'codex'
    );
    expect(
      authorize(database, station.id, recipientId, RECIPIENT_THREAD, 'codex', 0)
    ).toBe(1);
    const stale = sendForDelivery(
      database,
      senderId,
      'recipient',
      'stale-message'
    );
    expect(
      authorize(
        database,
        station.id,
        recipientId,
        RECIPIENT_THREAD,
        'codex',
        1,
        ['--rex-block-id', 'replacement-block']
      )
    ).toBe(2);
    const staleResult = runDeliveryCli(
      database,
      fake.executable,
      deliveryArguments(senderId, station.id, stale.id, 'stale-delivery')
    );
    expect(staleResult.success).toBe(false);
    expect(staleResult.stderr.toString()).toContain(
      'Message target is missing, stale, or unmanaged'
    );
    expect(existsSync(fake.counter)).toBe(false);

    const acceptedMessage = sendForDelivery(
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
    const first = runDeliveryCli(database, fake.executable, arguments_);
    const duplicate = runDeliveryCli(database, fake.executable, arguments_);
    expect(first.success).toBe(true);
    expect(first.stderr.toString()).toBe('');
    expect(duplicate.success).toBe(true);
    const accepted = attemptSchema.parse(JSON.parse(first.stdout.toString()));
    expect(JSON.parse(duplicate.stdout.toString())).toEqual(accepted);
    expect(accepted).toMatchObject({
      acceptedReceiptId: QUEUE_ID,
      messageId: acceptedMessage.id,
      status: 'accepted_pending',
      targetNativeConversationId: RECIPIENT_THREAD,
    });
    expect(readFileSync(fake.counter, 'utf-8')).toBe('x');

    const attempts = z
      .object({ attempts: z.array(attemptSchema) })
      .parse(
        runCli(database, [
          'message',
          'attempts',
          '--actor-id',
          senderId,
          '--message-id',
          acceptedMessage.id,
          '--operator-reference',
          'test:attempt-readback',
        ])
      );
    expect(attempts.attempts).toEqual([accepted]);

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
        DISPATCH_NEXT_ACTOR_NATIVE_ID: RECIPIENT_THREAD,
        DISPATCH_NEXT_ACTOR_PROFILE: 'default',
        DISPATCH_NEXT_ACTOR_PROVIDER: 'codex',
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
  });
});
