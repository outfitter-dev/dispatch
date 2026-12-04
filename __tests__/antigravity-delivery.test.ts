import { expect, test } from 'bun:test';

import { deliverAntigravityMessage } from '../src/delivery/antigravity.js';
import { launchAntigravity } from '../src/runtime/antigravity.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { openIdentityStore } from '../src/store/identity/store.js';

test('retries a failed load with the same attempt and holds a lost prompt response', async () => {
  const identity = openIdentityStore(':memory:').unwrap();
  try {
    const { id: stationId } = identity
      .ensureStation({ name: 'local' })
      .unwrap();
    const sender = identity
      .registerConversation({
        nativeConversationId: 'test-sender',
        profileKey: 'default',
        provider: 'codex',
        stationId,
      })
      .unwrap().conversation;
    const launched = await launchAntigravity(
      identity,
      {
        cwd: '/tmp',
        executable: '/bin/agy',
        name: 'reviewer',
        profile: 'dis132',
        stationId,
      },
      () => Promise.resolve('exact-session')
    );
    const enrollment = launched.unwrap();
    expect(
      identity
        .resolveConversation({
          provider: 'antigravity',
          reference: 'reviewer',
          stationId,
        })
        .unwrap().id
    ).toBe(enrollment.id);
    const inbox = createInboxStore(identity).unwrap();
    const message = inbox
      .send({
        activation: 'request_delivery',
        body: 'synthetic payload',
        idempotencyKey: 'delivery-test-message',
        recipientReference: enrollment.id,
        senderActorId: sender.id,
        stationId,
      })
      .unwrap();
    let sessions = 0;
    const input: Parameters<typeof deliverAntigravityMessage>[0] = {
      connect: (options, operation) => {
        expect(options.sessionId).toBe('exact-session');
        expect(inbox.listAttempts(message.id).unwrap()[0]?.status).toBe(
          'reserved'
        );
        sessions += 1;
        return Promise.resolve(
          operation({
            id: 'exact-session',
            prompt: async () => {
              expect(inbox.listAttempts(message.id).unwrap()[0]?.status).toBe(
                'submitting'
              );
              await Promise.resolve();
              throw new Error('connection closed after submission');
            },
          })
        );
      },
      idempotencyKey: 'delivery-test-attempt',
      identity,
      inbox,
      localStationId: stationId,
      message,
    };
    const failedLoad = await deliverAntigravityMessage({
      ...input,
      connect: () => Promise.reject(new Error('session load failed')),
    });
    expect(failedLoad.isErr()).toBe(true);
    const [reservation] = inbox.listAttempts(message.id).unwrap();
    expect(reservation?.status).toBe('reserved');
    const initial = await deliverAntigravityMessage(input);
    const first = initial.unwrap();
    expect(reservation?.id).toBe(first.id);
    expect(first.status).toBe('unknown');
    const replay = await deliverAntigravityMessage(input);
    expect(replay.unwrap()).toEqual(first);
    const another = await deliverAntigravityMessage({
      ...input,
      idempotencyKey: 'other-key',
    });
    expect(another.isErr()).toBe(true);
    expect(sessions).toBe(1);
  } finally {
    identity.close();
  }
});
