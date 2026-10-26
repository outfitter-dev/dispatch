import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deriveMcpTools, deriveToolName } from '@ontrails/mcp';
import { createMcpHarness } from '@ontrails/testing/mcp';

import { actorBoundaryFor, setupMessaging } from './message-surface-fixture.js';
import { actorMessagingApp, createActorMcpBoundary } from '../src/mcp-actor.js';
import { openIdentityStore } from '../src/store/identity/store.js';

describe('actor MCP boundary', () => {
  test('derives actor and native provenance from trusted context only', async () => {
    const context = setupMessaging();
    const sender = createMcpHarness({
      ...actorBoundaryFor(context.senderId, 'native-sender', 'codex'),
      graph: actorMessagingApp,
      resources: { 'store.identity': context.services.identityStore },
    });
    const send = await sender.callTool(
      deriveToolName(actorMessagingApp.name, 'message.send'),
      {
        actorId: context.recipientId,
        body: 'from actor',
        idempotencyKey: 'actor-send',
        operatorReference: 'spoofed',
        recipientReference: 'recipient',
      }
    );
    expect(send.isError).toBe(false);
    expect(send.structuredContent).toMatchObject({
      message: { senderActorId: context.senderId },
    });
    const persisted = context.services.inboxStore
      .listInbox(context.recipientId)
      .unwrap()
      .at(0);
    if (persisted === undefined) {
      throw new Error(
        'Expected the shared identity database to contain a message'
      );
    }

    const recipient = createMcpHarness({
      ...actorBoundaryFor(context.recipientId, 'native-recipient', 'claude'),
      graph: actorMessagingApp,
      resources: { 'store.identity': context.services.identityStore },
    });
    const listed = await recipient.callTool(
      deriveToolName(actorMessagingApp.name, 'inbox.list'),
      {}
    );
    expect(listed.structuredContent).toMatchObject({
      messages: [{ id: persisted.id }],
    });
    const shown = await recipient.callTool(
      deriveToolName(actorMessagingApp.name, 'message.show'),
      { messageId: persisted.id }
    );
    expect(shown.structuredContent).toMatchObject({
      message: { senderActorId: context.senderId },
    });
    const read = await recipient.callTool(
      deriveToolName(actorMessagingApp.name, 'message.read'),
      { messageId: persisted.id }
    );
    expect(read.isError).toBe(false);
    expect(read.structuredContent).toMatchObject({
      fact: {
        actorId: context.recipientId,
        provenance: {
          kind: 'native_tool',
          reference: `actor-mcp:${context.recipientId}:claude:native-recipient:generation:1`,
        },
      },
    });
    const ack = await recipient.callTool(
      deriveToolName(actorMessagingApp.name, 'message.ack'),
      { messageId: persisted.id }
    );
    expect(ack.structuredContent).toMatchObject({
      fact: { factType: 'ack', provenance: { kind: 'native_tool' } },
    });
    const reply = await recipient.callTool(
      deriveToolName(actorMessagingApp.name, 'message.reply'),
      {
        body: 'actor response',
        idempotencyKey: 'actor-reply',
        messageId: persisted.id,
      }
    );
    expect(reply.structuredContent).toMatchObject({
      message: { replyTo: persisted.id, senderActorId: context.recipientId },
    });
    context.services.identityStore.close();
  });

  test('does not render actor, provenance, or operator-only attempt tools', () => {
    const tools = deriveMcpTools(actorMessagingApp).unwrap();
    const schemas = JSON.stringify(tools.map((tool) => tool.inputSchema));
    expect(schemas).not.toContain('actorId');
    expect(schemas).not.toContain('operatorReference');
    expect(schemas).not.toContain('provenance');
    expect(tools.map((tool) => tool.trailId).toSorted()).toEqual([
      'inbox.list',
      'message.ack',
      'message.read',
      'message.reply',
      'message.send',
      'message.show',
    ]);
  });

  test('fails closed after the bound generation becomes stale', async () => {
    const context = setupMessaging();
    const actor = createMcpHarness({
      ...actorBoundaryFor(context.recipientId, 'native-recipient', 'claude'),
      graph: actorMessagingApp,
      resources: { 'store.identity': context.services.identityStore },
    });
    context.services.identityStore
      .bindRuntime({
        authority: 'manage',
        conversationId: context.recipientId,
        expectedGeneration: 1,
        nativeConversationId: 'native-recipient',
        profileKey: 'default',
        provider: 'claude',
        rexBlockId: 'replacement',
        stationId: context.stationId,
      })
      .unwrap();
    const result = await actor.callTool(
      deriveToolName(actorMessagingApp.name, 'inbox.list'),
      {}
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { text: 'Actor binding is stale or unauthorized', type: 'text' },
    ]);
    context.services.identityStore.close();
  });

  test('holds actor authorization and writes in one immediate transaction', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-actor-race-'));
    const path = join(directory, 'dispatch.sqlite');
    const context = setupMessaging(path);
    const second = openIdentityStore(path).unwrap();
    second.databaseConnection().exec('PRAGMA busy_timeout = 0');
    const message = context.services.inboxStore
      .send({
        body: 'race target',
        idempotencyKey: 'race-message',
        recipientReference: 'recipient',
        senderActorId: context.senderId,
        stationId: context.stationId,
      })
      .unwrap();
    const actor = createMcpHarness({
      ...actorBoundaryFor(context.recipientId, 'native-recipient', 'claude'),
      graph: actorMessagingApp,
      resources: { 'store.identity': context.services.identityStore },
    });

    const originalCurrentBinding =
      context.services.identityStore.currentBinding.bind(
        context.services.identityStore
      );
    let rotationAttempted = false;
    let rotationBlocked = false;
    Object.defineProperty(context.services.identityStore, 'currentBinding', {
      configurable: true,
      value: (conversationId: string) => {
        const current = originalCurrentBinding(conversationId);
        if (!rotationAttempted) {
          rotationAttempted = true;
          rotationBlocked = second
            .bindRuntime({
              authority: 'manage',
              conversationId: context.recipientId,
              expectedGeneration: 1,
              nativeConversationId: 'native-recipient',
              profileKey: 'default',
              provider: 'claude',
              rexBlockId: 'replacement',
              stationId: context.stationId,
            })
            .isErr();
        }
        return current;
      },
    });
    const firstAck = await actor.callTool(
      deriveToolName(actorMessagingApp.name, 'message.ack'),
      { messageId: message.id }
    );
    expect(firstAck.isError).toBe(false);
    expect(rotationAttempted).toBe(true);
    expect(rotationBlocked).toBe(true);

    Reflect.deleteProperty(context.services.identityStore, 'currentBinding');
    expect(
      second
        .bindRuntime({
          authority: 'manage',
          conversationId: context.recipientId,
          expectedGeneration: 1,
          nativeConversationId: 'native-recipient',
          profileKey: 'default',
          provider: 'claude',
          rexBlockId: 'replacement',
          stationId: context.stationId,
        })
        .isOk()
    ).toBe(true);
    const staleCalls: readonly Readonly<{
      input: Record<string, unknown>;
      trailId: string;
    }>[] = [
      { input: { messageId: message.id }, trailId: 'message.ack' },
      {
        input: {
          body: 'stale reply',
          idempotencyKey: 'stale-reply',
          messageId: message.id,
        },
        trailId: 'message.reply',
      },
      {
        input: {
          body: 'stale send',
          idempotencyKey: 'stale-send',
          recipientReference: 'sender',
        },
        trailId: 'message.send',
      },
    ];
    for (const call of staleCalls) {
      const stale = await actor.callTool(
        deriveToolName(actorMessagingApp.name, call.trailId),
        call.input
      );
      expect(stale.isError).toBe(true);
    }
    expect(
      context.services.inboxStore.listFacts(message.id).unwrap()
    ).toHaveLength(1);
    expect(
      context.services.inboxStore.listInbox(context.senderId).unwrap()
    ).toEqual([]);

    second.close();
    context.services.identityStore.close();
    rmSync(directory, { force: true, recursive: true });
  });

  test('rejects incomplete actor environment before opening a surface', () => {
    const result = createActorMcpBoundary({
      DISPATCH_NEXT_ACTOR_ID: 'rs_00000000000000000000000001',
    });
    expect(result.isErr()).toBe(true);
  });
});
