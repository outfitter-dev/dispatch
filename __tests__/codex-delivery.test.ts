import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError, Result } from '@ontrails/core';
import type { Result as TrailsResult } from '@ontrails/core';

import { deliverCodexMessage } from '../src/delivery/codex.js';
import type { CodexDeliveryLedger } from '../src/delivery/codex.js';
import { CodexQueueError } from '../src/providers/codex-queue.js';
import type {
  CodexQueueInput,
  CodexQueueOutcome,
} from '../src/providers/codex-queue.js';
import { InboxStore } from '../src/store/inbox/store.js';
import type {
  InboxStoreDependencies,
  SendMessageInput,
} from '../src/store/inbox/types.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
  Provider,
  RuntimeAuthority,
} from '../src/store/identity/types.js';

const THREAD_ID = '01a17a2d-2548-76f1-911b-2e25786bd7bf';
const QUEUE_ID = '01a17a2d-7312-71f2-bb72-407e357b67af';
const directories: string[] = [];

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-codex-delivery-'));
  directories.push(directory);
  return join(directory, 'dispatch.sqlite');
};

const executable = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-codex-executable-'));
  directories.push(directory);
  const path = join(directory, 'codex');
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
};

const identityDependencies = (): IdentityStoreDependencies => {
  const ids: Record<IdentityIdKind, string[]> = {
    rs: ['rs_00000000000000000000000001', 'rs_00000000000000000000000002'],
    st: ['st_00000000000000000000000001'],
  };
  return {
    clock: () => '2026-10-26T21:00:00.000Z',
    idGenerator: (kind) => {
      const id = ids[kind].shift();
      if (id === undefined) {
        throw new Error(`No ${kind} test ID remains`);
      }
      return id;
    },
  };
};

const inboxDependencies = (): InboxStoreDependencies => {
  const attemptIds = ['attempt-1', 'attempt-2'];
  const messageIds = ['message-1', 'message-2'];
  return {
    attemptIdGenerator: () => {
      const id = attemptIds.shift();
      if (id === undefined) {
        throw new Error('No attempt test ID remains');
      }
      return id;
    },
    clock: () => '2026-10-26T21:01:00.000Z',
    messageIdGenerator: () => {
      const id = messageIds.shift();
      if (id === undefined) {
        throw new Error('No message test ID remains');
      }
      return id;
    },
  };
};

type SetupOptions = Readonly<{
  authority?: RuntimeAuthority;
  bind?: boolean;
  body?: string;
  nativeConversationId?: string;
  profileKey?: string;
  provider?: Provider;
}>;

const setup = (options: SetupOptions = {}) => {
  const path = temporaryDatabase();
  const identity = openIdentityStore(path, identityDependencies()).unwrap();
  const station = identity.ensureStation({ name: 'Local' }).unwrap();
  const sender = identity
    .registerConversation({
      nativeConversationId: 'sender-native',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    })
    .unwrap().conversation;
  const provider = options.provider ?? 'codex';
  const profileKey = options.profileKey ?? 'default';
  const nativeConversationId = options.nativeConversationId ?? THREAD_ID;
  const recipient = identity
    .registerConversation({
      alias: 'recipient',
      nativeConversationId,
      profileKey,
      provider,
      stationId: station.id,
    })
    .unwrap().conversation;
  if (options.bind ?? true) {
    identity
      .bindRuntime({
        authority: options.authority ?? 'manage',
        conversationId: recipient.id,
        expectedGeneration: 0,
        nativeConversationId,
        profileKey,
        provider,
        stationId: station.id,
      })
      .unwrap();
  }
  const dependencies = inboxDependencies();
  const inbox = new InboxStore(identity, dependencies);
  const sendInput: SendMessageInput = {
    activation: 'request_delivery',
    body: options.body ?? 'Please review the durable request.',
    idempotencyKey: 'message-intent',
    recipientProvider: provider,
    recipientReference: 'recipient',
    senderActorId: sender.id,
    stationId: station.id,
  };
  const message = inbox.send(sendInput).unwrap();
  return {
    dependencies,
    identity,
    inbox,
    message,
    path,
    recipient,
    station,
  };
};

const accepted = (): TrailsResult<CodexQueueOutcome, CodexQueueError> =>
  Result.ok({
    queueId: QUEUE_ID,
    status: 'accepted_pending',
    threadId: THREAD_ID,
  });

const unknown = (): TrailsResult<CodexQueueOutcome, CodexQueueError> =>
  Result.ok({ status: 'unknown' });

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('deliverCodexMessage', () => {
  test('persists native acceptance without promoting read or acknowledgment', async () => {
    const context = setup();
    const submissions: CodexQueueInput[] = [];

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'delivery-intent',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: (input) => {
        submissions.push(input);
        return Promise.resolve(accepted());
      },
    });

    expect(result.unwrap()).toMatchObject({
      acceptedReceiptId: QUEUE_ID,
      status: 'accepted_pending',
      targetNativeConversationId: THREAD_ID,
    });
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.threadId).toBe(THREAD_ID);
    expect(submissions[0]?.message).toContain(
      `Dispatch Next message ID: ${context.message.id}`
    );
    expect(submissions[0]?.message).toContain(context.message.body);
    expect(submissions[0]?.message).toContain('read and acknowledge');
    expect(submissions[0]?.message).toContain('reply');
    expect(context.inbox.listFacts(context.message.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test('returns a prior intent without another provider write', async () => {
    const context = setup();
    let submissionCount = 0;
    const input = {
      codexPath: executable(),
      idempotencyKey: 'same-intent',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submissionCount += 1;
        return Promise.resolve(accepted());
      },
    };

    const first = await deliverCodexMessage(input);
    const duplicate = await deliverCodexMessage(input);

    expect(duplicate.unwrap()).toEqual(first.unwrap());
    expect(submissionCount).toBe(1);
    expect(
      context.inbox.listAttempts(context.message.id).unwrap()
    ).toHaveLength(1);
    context.identity.close();
  });

  test.each([
    { label: 'non-Codex provider', options: { provider: 'claude' as const } },
    { label: 'non-default profile', options: { profileKey: 'work' } },
    {
      label: 'non-UUID native target',
      options: { nativeConversationId: 'not-a-uuid' },
    },
  ])('rejects unsupported $label before submission', async ({ options }) => {
    const context = setup(options);
    let submitted = false;

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'unsupported',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    });

    expect(result.isErr()).toBe(true);
    expect(submitted).toBe(false);
    expect(context.inbox.listAttempts(context.message.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test('rejects a non-local station before submission', async () => {
    const context = setup();
    let submitted = false;

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'wrong-station',
      inbox: context.inbox,
      localStationId: 'st_00000000000000000000000002',
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    });

    expect(result.isErr()).toBe(true);
    expect(submitted).toBe(false);
    expect(context.inbox.listAttempts(context.message.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test('rejects an argv-incompatible NUL body before reserving or submitting', async () => {
    const context = setup({ body: 'valid inbox text\0invalid argv suffix' });
    let submitted = false;

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'nul-body',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    });

    expect(result.isErr()).toBe(true);
    expect(submitted).toBe(false);
    expect(context.inbox.listAttempts(context.message.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test.each([
    { authority: 'observe' as const, bind: true, label: 'observe authority' },
    { bind: false, label: 'missing binding' },
  ])('does not submit with $label', async (options) => {
    const context = setup(options);
    let submitted = false;

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'unmanaged',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    });

    expect(result.isErr()).toBe(true);
    expect(submitted).toBe(false);
    expect(context.inbox.listAttempts(context.message.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test('does not submit a message whose frozen binding generation is stale', async () => {
    const context = setup();
    context.identity
      .bindRuntime({
        authority: 'manage',
        conversationId: context.recipient.id,
        expectedGeneration: 1,
        nativeConversationId: THREAD_ID,
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'replacement-block',
        stationId: context.station.id,
      })
      .unwrap();
    let submitted = false;

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'stale-generation',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    });

    expect(result.isErr()).toBe(true);
    expect(submitted).toBe(false);
    expect(context.inbox.listAttempts(context.message.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test('rechecks the exact target after reservation and before provider I/O', async () => {
    const context = setup();
    let submitted = false;
    const ledger: CodexDeliveryLedger = {
      beginSubmission: (attemptId) => context.inbox.beginSubmission(attemptId),
      getMessage: (messageId) => context.inbox.getMessage(messageId),
      listAttempts: (messageId) => context.inbox.listAttempts(messageId),
      recordAcceptedPending: (input) =>
        context.inbox.recordAcceptedPending(input),
      recordRejected: (input) => context.inbox.recordRejected(input),
      recordUnknown: (input) => context.inbox.recordUnknown(input),
      reserveAttempt: (input) => {
        const reserved = context.inbox.reserveAttempt(input);
        context.identity
          .bindRuntime({
            authority: 'observe',
            conversationId: context.recipient.id,
            expectedGeneration: 1,
            nativeConversationId: THREAD_ID,
            profileKey: 'default',
            provider: 'codex',
            stationId: context.station.id,
          })
          .unwrap();
        return reserved;
      },
    };

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'raced-target',
      inbox: ledger,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    });

    expect(result.isErr()).toBe(true);
    expect(result.isErr() ? result.error : null).toBeInstanceOf(ConflictError);
    expect(submitted).toBe(false);
    expect(
      context.inbox.listAttempts(context.message.id).unwrap()[0]
    ).toMatchObject({ status: 'reserved' });
    context.identity.close();
  });

  test('persists deterministic transport rejection without leaking prompt data', async () => {
    const context = setup();

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'rejected',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () =>
        Promise.resolve(
          Result.err(
            new CodexQueueError(
              'rejected',
              'invalid_message',
              'sensitive provider detail'
            )
          )
        ),
    });

    expect(result.unwrap()).toMatchObject({
      status: 'rejected',
      terminalEvidence: {
        kind: 'native_tool',
        reference: 'codex_queue_rejected:invalid_message',
      },
    });
    expect(JSON.stringify(result.unwrap())).not.toContain(
      'sensitive provider detail'
    );
    context.identity.close();
  });

  test('holds a lost response as unknown and never blindly resubmits it', async () => {
    const context = setup();
    let submissionCount = 0;
    const input = {
      codexPath: executable(),
      idempotencyKey: 'lost-response',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submissionCount += 1;
        return Promise.resolve(unknown());
      },
    };

    const first = await deliverCodexMessage(input);
    const duplicate = await deliverCodexMessage(input);

    expect(first.unwrap()).toMatchObject({
      status: 'unknown',
      unknownReason: 'provider_result_unavailable',
    });
    expect(duplicate.unwrap()).toEqual(first.unwrap());
    expect(submissionCount).toBe(1);
    context.identity.close();
  });

  test('leaves an interrupted submitting attempt held after reopen without resubmitting', async () => {
    const context = setup();
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'interrupted',
        messageId: context.message.id,
        scope: 'codex-native-queue',
      })
      .unwrap();
    context.inbox.beginSubmission(attempt.id).unwrap();
    context.identity.close();
    const reopenedIdentity = openIdentityStore(
      context.path,
      identityDependencies()
    ).unwrap();
    const reopened = new InboxStore(reopenedIdentity, context.dependencies);
    let submitted = false;

    const result = await deliverCodexMessage({
      codexPath: executable(),
      idempotencyKey: 'interrupted',
      inbox: reopened,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    });

    expect(result.unwrap()).toMatchObject({
      id: attempt.id,
      status: 'submitting',
      unknownReason: null,
    });
    expect(submitted).toBe(false);
    reopenedIdentity.close();
  });

  test('rechecks executable and exact authority before resuming reserved work', async () => {
    const context = setup();
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'reserved-preflight',
        messageId: context.message.id,
        scope: 'codex-native-queue',
      })
      .unwrap();
    let submitted = false;
    const deliveryInput = {
      idempotencyKey: 'reserved-preflight',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submitted = true;
        return Promise.resolve(accepted());
      },
    };

    const unavailable = await deliverCodexMessage({
      ...deliveryInput,
      codexPath: `${context.path}.missing-codex`,
    });
    expect(unavailable.isErr()).toBe(true);
    expect(context.inbox.getAttempt(attempt.id).unwrap().status).toBe(
      'reserved'
    );

    context.identity
      .bindRuntime({
        authority: 'manage',
        conversationId: context.recipient.id,
        expectedGeneration: 1,
        nativeConversationId: THREAD_ID,
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'replacement-block',
        stationId: context.station.id,
      })
      .unwrap();
    const stale = await deliverCodexMessage({
      ...deliveryInput,
      codexPath: executable(),
    });
    expect(stale.isErr()).toBe(true);
    expect(submitted).toBe(false);
    expect(context.inbox.getAttempt(attempt.id).unwrap().status).toBe(
      'reserved'
    );
    context.identity.close();
  });

  test('resumes a reserved attempt after reopen exactly once', async () => {
    const context = setup();
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'reserved-before-crash',
        messageId: context.message.id,
        scope: 'codex-native-queue',
      })
      .unwrap();
    context.identity.close();
    const reopenedIdentity = openIdentityStore(
      context.path,
      identityDependencies()
    ).unwrap();
    const reopened = new InboxStore(reopenedIdentity, context.dependencies);
    let submissionCount = 0;
    const input = {
      codexPath: executable(),
      idempotencyKey: 'reserved-before-crash',
      inbox: reopened,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submissionCount += 1;
        return Promise.resolve(accepted());
      },
    };

    const recovered = await deliverCodexMessage(input);
    const duplicate = await deliverCodexMessage(input);

    expect(recovered.unwrap()).toMatchObject({
      acceptedReceiptId: QUEUE_ID,
      id: attempt.id,
      status: 'accepted_pending',
    });
    expect(duplicate.unwrap()).toEqual(recovered.unwrap());
    expect(submissionCount).toBe(1);
    expect(reopened.listAttempts(context.message.id).unwrap()).toHaveLength(1);
    reopenedIdentity.close();
  });

  test('does not let a concurrent duplicate steal the first submission receipt', async () => {
    const context = setup();
    const started = Promise.withResolvers<boolean>();
    const receipt =
      Promise.withResolvers<TrailsResult<CodexQueueOutcome, CodexQueueError>>();
    let submissionCount = 0;
    const input = {
      codexPath: executable(),
      idempotencyKey: 'concurrent',
      inbox: context.inbox,
      localStationId: context.station.id,
      messageId: context.message.id,
      submit: () => {
        submissionCount += 1;
        started.resolve(true);
        return receipt.promise;
      },
    };

    const first = deliverCodexMessage(input);
    await started.promise;
    const duplicate = await deliverCodexMessage(input);
    expect(duplicate.unwrap().status).toBe('submitting');
    expect(submissionCount).toBe(1);
    receipt.resolve(accepted());

    const completed = await first;
    expect(completed.unwrap()).toMatchObject({
      acceptedReceiptId: QUEUE_ID,
      status: 'accepted_pending',
    });
    expect(context.inbox.getAttempt('attempt-1').unwrap().status).toBe(
      'accepted_pending'
    );
    context.identity.close();
  });
});
