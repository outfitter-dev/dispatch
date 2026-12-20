import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SURFACE_KEY, executeTrail } from '@ontrails/core';

import { ACTOR_MCP_TRAIL_IDS } from '../src/mcp-actor.js';
import { mcpTrailAllowlist } from '../src/mcp-boundary.js';
import { identityStoreResource } from '../src/services/identity.js';
import { createInboxServices } from '../src/services/inbox.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { messageDeliver } from '../src/trails/message-deliver.js';
import { operatorPermit } from './operator-permit-fixture.js';
import { dispatchScopes } from '../src/permits.js';

const THREAD_ID = '01a17a2d-2548-76f1-911b-2e25786bd7bf';
const QUEUE_ID = '01a17a2d-7312-71f2-bb72-407e357b67af';
const directories: string[] = [];

const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-delivery-surface-'));
  directories.push(directory);
  const counter = join(directory, 'invocations');
  const executable = join(directory, 'codex');
  writeFileSync(
    executable,
    `#!/bin/sh\nprintf x >> "${counter}"\nprintf 'Queued message ${QUEUE_ID} for thread %s.\\n' "$3"\n`,
    { mode: 0o700 }
  );
  chmodSync(executable, 0o700);

  const identity = openIdentityStore(
    join(directory, 'dispatch.sqlite')
  ).unwrap();
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const sender = identity
    .registerConversation({
      hostId: host.id,
      nativeConversationId: 'sender-native',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  const recipient = identity
    .registerConversation({
      hostId: host.id,
      nativeConversationId: THREAD_ID,
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  const outsider = identity
    .registerConversation({
      hostId: host.id,
      nativeConversationId: 'outsider-native',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  identity
    .bindRuntime({
      authority: 'manage',
      conversationId: recipient.id,
      expectedGeneration: 0,
      hostId: host.id,
      nativeConversationId: THREAD_ID,
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap();
  const services = createInboxServices(identity).unwrap();
  const message = services.inboxStore
    .send({
      activation: 'request_delivery',
      body: 'Review the durable request.',
      hostId: host.id,
      idempotencyKey: 'message-intent',
      recipientReference: recipient.id,
      senderActorId: sender.id,
    })
    .unwrap();
  return {
    counter,
    executable,
    host,
    identity,
    message,
    outsider,
    recipient,
    resources: { [identityStoreResource.id]: identity },
    sender,
  };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('message.deliver surface', () => {
  test('declares a CLI-only public write contract without provider controls', () => {
    expect(messageDeliver.id).toBe('message.deliver');
    expect(messageDeliver.intent).toBe('write');
    expect(messageDeliver.permit).toEqual({
      scopes: [dispatchScopes.message],
    });
    expect(messageDeliver.allowedSurfaces).toEqual(['cli']);
    expect(messageDeliver.resources).toEqual([identityStoreResource]);
    expect(Object.keys(messageDeliver.input.shape).toSorted()).toEqual([
      'actorId',
      'idempotencyKey',
      'localHostId',
      'messageId',
      'operatorReference',
    ]);
    expect(mcpTrailAllowlist).not.toContain('message.deliver');
    expect(ACTOR_MCP_TRAIL_IDS).not.toContain('message.deliver');
  });

  test('delivers an owned message through the trusted executable path', async () => {
    const context = fixture();
    const result = await executeTrail(
      messageDeliver,
      {
        actorId: context.sender.id,
        idempotencyKey: 'delivery-intent',
        localHostId: context.host.id,
        messageId: context.message.id,
        operatorReference: 'test:delivery',
      },
      {
        ctx: {
          env: { DISPATCH_CODEX_PATH: context.executable },
          permit: operatorPermit,
        },
        resources: context.resources,
      }
    );

    expect(result.unwrap()).toMatchObject({
      acceptedReceiptId: QUEUE_ID,
      messageId: context.message.id,
      status: 'accepted_pending',
      targetNativeConversationId: THREAD_ID,
    });
    expect(readFileSync(context.counter, 'utf-8')).toBe('x');
    context.identity.close();
  });

  test('rejects non-owners and MCP callers before provider I/O', async () => {
    const context = fixture();
    const input = {
      actorId: context.outsider.id,
      idempotencyKey: 'delivery-intent',
      localHostId: context.host.id,
      messageId: context.message.id,
      operatorReference: 'test:delivery',
    };
    const outsider = await executeTrail(messageDeliver, input, {
      ctx: {
        env: { DISPATCH_CODEX_PATH: context.executable },
        permit: operatorPermit,
      },
      resources: context.resources,
    });
    expect(outsider.isErr()).toBe(true);

    const mcp = await executeTrail(
      messageDeliver,
      { ...input, actorId: context.sender.id },
      {
        ctx: {
          env: { DISPATCH_CODEX_PATH: context.executable },
          extensions: { [SURFACE_KEY]: 'mcp' },
          permit: operatorPermit,
        },
        resources: context.resources,
      }
    );
    expect(mcp.isErr()).toBe(true);
    expect(() => readFileSync(context.counter, 'utf-8')).toThrow();
    context.identity.close();
  });
});
