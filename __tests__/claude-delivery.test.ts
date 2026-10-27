import { afterEach, describe, expect, test } from 'bun:test';

import { Result } from '@ontrails/core';

import { deliverClaudeMessage } from '../src/delivery/claude.js';
import { ClaudeChannelSubmissionError } from '../src/providers/claude-channel-client.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import type { ClaudeChannelSubmitInput } from '../src/providers/claude-channel-client.js';
import type { ClaudeChannelAccepted } from '../src/providers/claude-channel-protocol.js';
import type { IdentityStore } from '../src/store/identity/store.js';
import type { Provider } from '../src/store/identity/types.js';
import type { InboxStore } from '../src/store/inbox/store.js';

const stores: IdentityStore[] = [];
let sequence = 0;

type Fixture = Readonly<{
  inbox: InboxStore;
  messageId: string;
  recipientId: string;
  stationId: string;
}>;

const fixture = (
  options: {
    body?: string;
    nativeSessionId?: string;
    profileKey?: string;
    provider?: Provider;
  } = {}
): Fixture => {
  sequence += 1;
  let identitySequence = 0;
  const identity = openIdentityStore(':memory:', {
    clock: () => '2026-10-26T22:00:00.000Z',
    idGenerator: (kind) => {
      identitySequence += 1;
      return kind === 'st'
        ? `st_${String(sequence).padStart(26, '0')}`
        : `rs_${String(sequence * 10 + identitySequence).padStart(26, '0')}`;
    },
  }).unwrap();
  stores.push(identity);
  const station = identity
    .ensureStation({ name: `local-${sequence}` })
    .unwrap();
  const sender = identity
    .registerConversation({
      nativeConversationId: `sender-native-${sequence}`,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    })
    .unwrap().conversation;
  const provider = options.provider ?? 'claude';
  const profileKey = options.profileKey ?? 'default';
  const nativeSessionId =
    options.nativeSessionId ??
    `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
  const recipient = identity
    .registerConversation({
      alias: `recipient-${sequence}`,
      nativeConversationId: nativeSessionId,
      profileKey,
      provider,
      stationId: station.id,
    })
    .unwrap().conversation;
  identity
    .bindRuntime({
      authority: 'manage',
      conversationId: recipient.id,
      expectedGeneration: 0,
      nativeConversationId: nativeSessionId,
      profileKey,
      provider,
      stationId: station.id,
    })
    .unwrap();
  const inbox = createInboxStore(identity, {
    attemptIdGenerator: () => `attempt-${sequence}`,
    clock: () => '2026-10-26T22:00:00.000Z',
    messageIdGenerator: () => `message-${sequence}`,
  }).unwrap();
  const message = inbox
    .send({
      activation: 'request_delivery',
      body: options.body ?? 'Review the durable request and report the result.',
      idempotencyKey: `admission-${sequence}`,
      recipientProvider: provider,
      recipientReference: recipient.id,
      senderActorId: sender.id,
      stationId: station.id,
    })
    .unwrap();
  return {
    inbox,
    messageId: message.id,
    recipientId: recipient.id,
    stationId: station.id,
  };
};

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

describe('Claude delivery ledger bridge', () => {
  test('fences submission before I/O and records channel acceptance without an ACK', async () => {
    const state = fixture();
    let submitted: ClaudeChannelSubmitInput | undefined;

    const result = await deliverClaudeMessage({
      idempotencyKey: 'delivery-one',
      inbox: state.inbox,
      localStationId: state.stationId,
      messageId: state.messageId,
      socketPath: '/private/channel.sock',
      submit: (input) => {
        submitted = input;
        expect(state.inbox.getAttempt(input.deliveryId).unwrap().status).toBe(
          'submitting'
        );
        return Promise.resolve(
          Result.ok<ClaudeChannelAccepted>({
            deliveryId: input.deliveryId,
            outcome: 'accepted_pending',
          })
        );
      },
    });

    expect(result.isOk()).toBe(true);
    expect(result.unwrap()).toMatchObject({
      acceptedReceiptId: 'claude-channel:attempt-1',
      status: 'accepted_pending',
    });
    expect(submitted).toMatchObject({
      deliveryId: 'attempt-1',
      nativeSessionId: '00000000-0000-4000-8000-000000000001',
      ownerGeneration: 1,
      ownerId: state.recipientId,
      socketPath: '/private/channel.sock',
    });
    expect(submitted?.content).toContain('Dispatch message message-1');
    expect(submitted?.content).toContain(
      'Review the durable request and report the result.'
    );
    expect(submitted?.content).toContain('does not acknowledge this message');
    expect(state.inbox.listFacts(state.messageId).unwrap()).toEqual([]);
  });

  test('rejects unsupported station, provider, and profile before provider I/O', async () => {
    const cases = [
      { state: fixture(), stationId: 'st_99999999999999999999999999' },
      { state: fixture({ provider: 'codex' }) },
      { state: fixture({ profileKey: 'work' }) },
    ];
    let submissions = 0;
    const rejectSubmission = () => {
      submissions += 1;
      return Promise.resolve(
        Result.err(new ClaudeChannelSubmissionError('unknown'))
      );
    };

    for (const item of cases) {
      const result = await deliverClaudeMessage({
        idempotencyKey: `unsupported-${submissions}`,
        inbox: item.state.inbox,
        localStationId: item.stationId ?? item.state.stationId,
        messageId: item.state.messageId,
        socketPath: '/private/channel.sock',
        submit: rejectSubmission,
      });
      expect(result.isErr()).toBe(true);
      expect(
        item.state.inbox.listAttempts(item.state.messageId).unwrap()
      ).toEqual([]);
    }
    expect(submissions).toBe(0);
  });

  test('rejects a non-UUID native target before reserving or calling the provider', async () => {
    const state = fixture({ nativeSessionId: 'claude-session-not-a-uuid' });
    let submissions = 0;

    const result = await deliverClaudeMessage({
      idempotencyKey: 'invalid-native-target',
      inbox: state.inbox,
      localStationId: state.stationId,
      messageId: state.messageId,
      socketPath: '/private/channel.sock',
      submit: () => {
        submissions += 1;
        return Promise.resolve(
          Result.err(new ClaudeChannelSubmissionError('unknown'))
        );
      },
    });

    expect(result.isErr()).toBe(true);
    expect(state.inbox.listAttempts(state.messageId).unwrap()).toEqual([]);
    expect(submissions).toBe(0);
  });

  test('rejects invalid socket configuration before reserving or claiming an attempt', async () => {
    for (const socketPath of ['', 'relative/channel.sock']) {
      const state = fixture();
      let submissions = 0;
      const result = await deliverClaudeMessage({
        idempotencyKey: `invalid-socket-${submissions}`,
        inbox: state.inbox,
        localStationId: state.stationId,
        messageId: state.messageId,
        socketPath,
        submit: () => {
          submissions += 1;
          return Promise.resolve(
            Result.err(new ClaudeChannelSubmissionError('unknown'))
          );
        },
      });

      expect(result.isErr()).toBe(true);
      expect(state.inbox.listAttempts(state.messageId).unwrap()).toEqual([]);
      expect(submissions).toBe(0);
    }

    const reserved = fixture();
    const attempt = reserved.inbox
      .reserveAttempt({
        idempotencyKey: 'held-reserved',
        messageId: reserved.messageId,
        scope: 'claude-native-channel',
      })
      .unwrap();
    const invalidResume = await deliverClaudeMessage({
      idempotencyKey: 'held-reserved',
      inbox: reserved.inbox,
      localStationId: reserved.stationId,
      messageId: reserved.messageId,
      socketPath: '',
    });
    expect(invalidResume.isErr()).toBe(true);
    expect(reserved.inbox.getAttempt(attempt.id).unwrap().status).toBe(
      'reserved'
    );
    let resumedSubmissions = 0;
    const validResume = await deliverClaudeMessage({
      idempotencyKey: 'held-reserved',
      inbox: reserved.inbox,
      localStationId: reserved.stationId,
      messageId: reserved.messageId,
      socketPath: '/private/channel.sock',
      submit: (delivery) => {
        resumedSubmissions += 1;
        return Promise.resolve(
          Result.ok<ClaudeChannelAccepted>({
            deliveryId: delivery.deliveryId,
            outcome: 'accepted_pending',
          })
        );
      },
    });
    expect(validResume.unwrap().status).toBe('accepted_pending');
    expect(resumedSubmissions).toBe(1);
  });

  test('does not resubmit accepted, unknown, or already-submitting attempts', async () => {
    const accepted = fixture();
    let acceptedSubmissions = 0;
    const acceptedInput = {
      idempotencyKey: 'accepted-key',
      inbox: accepted.inbox,
      localStationId: accepted.stationId,
      messageId: accepted.messageId,
      socketPath: '/private/channel.sock',
      submit: (input: ClaudeChannelSubmitInput) => {
        acceptedSubmissions += 1;
        return Promise.resolve(
          Result.ok<ClaudeChannelAccepted>({
            deliveryId: input.deliveryId,
            outcome: 'accepted_pending',
          })
        );
      },
    };
    const firstAccepted = await deliverClaudeMessage(acceptedInput);
    const duplicateAccepted = await deliverClaudeMessage({
      ...acceptedInput,
      socketPath: '',
    });
    expect(firstAccepted.unwrap().status).toBe('accepted_pending');
    expect(duplicateAccepted.unwrap().status).toBe('accepted_pending');
    expect(acceptedSubmissions).toBe(1);

    const unknown = fixture();
    let unknownSubmissions = 0;
    const unknownInput = {
      ...acceptedInput,
      idempotencyKey: 'unknown-key',
      inbox: unknown.inbox,
      localStationId: unknown.stationId,
      messageId: unknown.messageId,
      submit: () => {
        unknownSubmissions += 1;
        return Promise.resolve(
          Result.err(new ClaudeChannelSubmissionError('unknown'))
        );
      },
    };
    const firstUnknown = await deliverClaudeMessage(unknownInput);
    const duplicateUnknown = await deliverClaudeMessage({
      ...unknownInput,
      socketPath: '',
    });
    expect(firstUnknown.unwrap().status).toBe('unknown');
    expect(duplicateUnknown.unwrap().status).toBe('unknown');
    expect(unknownSubmissions).toBe(1);

    const submitting = fixture();
    const attempt = submitting.inbox
      .reserveAttempt({
        idempotencyKey: 'submitting-key',
        messageId: submitting.messageId,
        scope: 'claude-native-channel',
      })
      .unwrap();
    submitting.inbox.beginSubmission(attempt.id).unwrap();
    let crashRecoverySubmissions = 0;
    const held = await deliverClaudeMessage({
      idempotencyKey: 'submitting-key',
      inbox: submitting.inbox,
      localStationId: submitting.stationId,
      messageId: submitting.messageId,
      socketPath: '',
      submit: () => {
        crashRecoverySubmissions += 1;
        return Promise.resolve(
          Result.err(new ClaudeChannelSubmissionError('unknown'))
        );
      },
    });
    expect(held.unwrap().status).toBe('submitting');
    expect(crashRecoverySubmissions).toBe(0);
  });

  test('lets only the submission claimant perform concurrent provider I/O', async () => {
    const state = fixture();
    const started = Promise.withResolvers<null>();
    const release = Promise.withResolvers<null>();
    let submissions = 0;
    const input = {
      idempotencyKey: 'concurrent-key',
      inbox: state.inbox,
      localStationId: state.stationId,
      messageId: state.messageId,
      socketPath: '/private/channel.sock',
      submit: async (delivery: ClaudeChannelSubmitInput) => {
        submissions += 1;
        started.resolve(null);
        await release.promise;
        return Result.ok<ClaudeChannelAccepted>({
          deliveryId: delivery.deliveryId,
          outcome: 'accepted_pending',
        });
      },
    };

    const first = deliverClaudeMessage(input);
    await started.promise;
    const duplicate = await deliverClaudeMessage(input);
    expect(duplicate.unwrap().status).toBe('submitting');
    expect(submissions).toBe(1);

    release.resolve(null);
    const accepted = await first;
    expect(accepted.unwrap().status).toBe('accepted_pending');
    expect(submissions).toBe(1);
  });

  test('delivers maximum-size ASCII and multibyte inbox bodies', async () => {
    for (const body of ['x'.repeat(64 * 1024), 'é'.repeat(32 * 1024)]) {
      const state = fixture({ body });
      let deliveredBytes = 0;
      const result = await deliverClaudeMessage({
        idempotencyKey: `maximum-${deliveredBytes}`,
        inbox: state.inbox,
        localStationId: state.stationId,
        messageId: state.messageId,
        socketPath: '/private/channel.sock',
        submit: (delivery) => {
          deliveredBytes = Buffer.byteLength(delivery.content, 'utf-8');
          return Promise.resolve(
            Result.ok<ClaudeChannelAccepted>({
              deliveryId: delivery.deliveryId,
              outcome: 'accepted_pending',
            })
          );
        },
      });
      expect(result.unwrap().status).toBe('accepted_pending');
      expect(deliveredBytes).toBeGreaterThan(64 * 1024);
    }
  });

  test('records deterministic rejection and ambiguous transport outcomes distinctly', async () => {
    const rejected = fixture();
    const rejection = await deliverClaudeMessage({
      idempotencyKey: 'rejected-key',
      inbox: rejected.inbox,
      localStationId: rejected.stationId,
      messageId: rejected.messageId,
      socketPath: '/private/channel.sock',
      submit: () =>
        Promise.resolve(
          Result.err(
            new ClaudeChannelSubmissionError('rejected', 'stale_owner')
          )
        ),
    });
    expect(rejection.unwrap()).toMatchObject({
      status: 'rejected',
      terminalEvidence: {
        kind: 'provider_evidence',
        reference: 'claude-channel:stale_owner',
      },
    });

    const unavailable = fixture();
    const noSocket = await deliverClaudeMessage({
      idempotencyKey: 'unavailable-key',
      inbox: unavailable.inbox,
      localStationId: unavailable.stationId,
      messageId: unavailable.messageId,
      socketPath: '/private/channel.sock',
      submit: () =>
        Promise.resolve(
          Result.err(new ClaudeChannelSubmissionError('unavailable'))
        ),
    });
    expect(noSocket.unwrap()).toMatchObject({
      status: 'rejected',
      terminalEvidence: {
        kind: 'native_tool',
        reference: 'claude-channel:unavailable',
      },
    });

    const unknown = fixture();
    const ambiguous = await deliverClaudeMessage({
      idempotencyKey: 'ambiguous-key',
      inbox: unknown.inbox,
      localStationId: unknown.stationId,
      messageId: unknown.messageId,
      socketPath: '/private/channel.sock',
      submit: () =>
        Promise.resolve(
          Result.err(new ClaudeChannelSubmissionError('unknown'))
        ),
    });
    expect(ambiguous.unwrap()).toMatchObject({
      status: 'unknown',
      unknownReason: 'provider_result_unavailable',
    });
  });
});
