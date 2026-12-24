import { describe, expect, test } from 'bun:test';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import type { AgentStopClient } from '../src/runtime/agent-stop.js';
import {
  evaluateUserPromptTombstone,
  stopManagedAgent,
} from '../src/runtime/agent-stop.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { codexThreadId, registerTestAgent } from './worker-daemon-fixture.js';

/** A managed agent in block:1 that an operator force-stops. */
const setup = async () => {
  const identity = openIdentityStore(':memory:').unwrap();
  const inbox = new InboxStore(identity);
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const nativeSessionId = codexThreadId();
  const agent = registerAgent(identity, {
    hostId: host.id,
    nativeSessionId,
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  const sender = registerTestAgent(identity, host.id);
  const authorize = (
    expectedGeneration: number,
    association: Readonly<Record<string, string>> = {}
  ) =>
    authorizeAgent(identity, {
      canonicalConversationId: agent.canonicalConversationId,
      confirm: true,
      expectedGeneration,
      hostId: host.id,
      nativeSessionId,
      operatorReference: 'op/test',
      profileKey: 'default',
      provider: 'codex',
      ...association,
    });
  const first = authorize(0, {
    rexBlockId: 'block:1',
    rexInstanceId: 'inst-1',
    rexServer: 'unix:///tmp/dispatch-test-rex.sock',
    rexSessionId: 'session:1',
  }).unwrap();
  let closed = false;
  const client: AgentStopClient = {
    forceCloseBlock: () => {
      closed = true;
      return true;
    },
    inspectTarget: () => ({
      blockId: 'block:1',
      found: !closed,
      instanceId: 'inst-1',
      processExited: closed,
      processGeneration: 'generation-1',
      processPid: 4242,
      sessionId: 'session:1',
    }),
    sendGracefulExit: () => ({ method: 'send_submit', sent: true }),
  };
  const stopped = await stopManagedAgent(
    identity,
    {
      confirm: true,
      conversationId: agent.canonicalConversationId,
      expectedBlockId: 'block:1',
      expectedInstanceId: 'inst-1',
      expectedProcessGeneration: 'generation-1',
      expectedProcessPid: 4242,
      expectedSessionId: 'session:1',
      force: true,
      hostId: host.id,
      operatorReference: 'op/test',
    },
    client,
    new ObservationStore(identity)
  );
  const send = (idempotencyKey: string) =>
    inbox.send({
      activation: 'request_delivery',
      body: 'hello',
      hostId: host.id,
      idempotencyKey,
      recipientReference: agent.canonicalConversationId,
      senderActorId: sender.id,
    });
  return {
    agent,
    authorize,
    first,
    identity,
    inbox,
    nativeSessionId,
    send,
    stopped,
  };
};

describe('Authorizing an agent again after it was stopped', () => {
  test('starts a new live generation that can receive deliveries', async () => {
    const fixture = await setup();
    try {
      expect(fixture.first.binding.generation).toBe(1);
      expect(fixture.stopped.unwrap().tombstoned).toBe(true);
      const ended = fixture.identity
        .currentBinding(fixture.agent.canonicalConversationId)
        .unwrap();
      expect(ended?.endedAt).not.toBeNull();

      const again = fixture.authorize(1).unwrap();
      expect(again.binding.generation).toBe(2);
      expect(again.binding.endedAt).toBeNull();
      // The stopped generation's Rex block is gone; the new one must not claim it.
      expect(again.binding).toMatchObject({
        processPid: null,
        rexBlockId: null,
        rexInstanceId: null,
        rexServer: null,
        rexSessionId: null,
      });
      const bindings = fixture.identity
        .listBindings(fixture.agent.canonicalConversationId)
        .unwrap();
      expect(bindings.map((binding) => binding.generation)).toEqual([1, 2]);
      // The first generation keeps the time it was stopped.
      expect(bindings[0]?.endedAt).toBe(ended?.endedAt ?? null);
      const prompt = (rexBlockId: string) =>
        evaluateUserPromptTombstone(fixture.identity, {
          hookEventName: 'UserPromptSubmit',
          nativeSessionId: fixture.nativeSessionId,
          provider: 'codex',
          rexBlockId,
        }).allowed;
      expect(prompt('block:2')).toBe(true);
      expect(prompt('block:1')).toBe(false);

      // A repeat of the same request returns the generation it created.
      expect(fixture.authorize(1).unwrap().binding.generation).toBe(2);
      expect(fixture.authorize(0).isErr()).toBe(true);

      const message = fixture.send('after-reauthorize').unwrap();
      expect(message.recipientBindingGeneration).toBe(2);
      expect(message.recipientAuthority).toBe('manage');
      expect(
        fixture.inbox
          .reserveAttempt({
            idempotencyKey: 'deliver-1',
            messageId: message.id,
            scope: 'codex-native-queue',
          })
          .isOk()
      ).toBe(true);
    } finally {
      fixture.identity.close();
    }
  });

  test('a message sent to a stopped agent freezes no delivery authority', async () => {
    const fixture = await setup();
    try {
      const message = fixture.send('while-stopped').unwrap();
      expect(message.recipientAuthority).toBeNull();
      expect(message.recipientBindingGeneration).toBeNull();
    } finally {
      fixture.identity.close();
    }
  });
});
