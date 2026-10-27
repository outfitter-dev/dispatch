import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError, ValidationError } from '@ontrails/core';
import type { Result } from '@ontrails/core';

import { createInboxStore, InboxStore } from '../src/store/inbox/store.js';
import type {
  DeliveryAttempt,
  EvidenceProvenance,
  InboxStoreDependencies,
  SendMessageInput,
} from '../src/store/inbox/types.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
} from '../src/store/identity/types.js';

const directories: string[] = [];
const consumptionFactTypes: readonly ('ack' | 'read' | 'reply')[] = [
  'read',
  'ack',
  'reply',
];

const errorOf = <TValue, TError>(result: Result<TValue, TError>): TError => {
  expect(result.isErr()).toBe(true);
  if (result.isOk()) {
    throw new Error('Expected an error result');
  }
  return result.error;
};

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-inbox-'));
  directories.push(directory);
  return join(directory, 'dispatch.sqlite');
};

const identityDependencies = (): IdentityStoreDependencies => {
  const ids: Record<IdentityIdKind, string[]> = {
    rs: [
      'rs_00000000000000000000000001',
      'rs_00000000000000000000000002',
      'rs_00000000000000000000000003',
    ],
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
  const messageIds = ['message-1', 'message-2', 'message-3', 'message-4'];
  const attemptIds = ['attempt-1', 'attempt-2', 'attempt-3'];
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

const setup = () => {
  const path = temporaryDatabase();
  const identity = openIdentityStore(path, identityDependencies()).unwrap();
  const station = identity.ensureStation({ name: 'Studio' }).unwrap();
  const sender = identity
    .registerConversation({
      alias: 'sender',
      nativeConversationId: 'native-sender',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    })
    .unwrap().conversation;
  const recipient = identity
    .registerConversation({
      alias: 'recipient',
      nativeConversationId: 'native-recipient',
      profileKey: 'default',
      provider: 'claude',
      stationId: station.id,
    })
    .unwrap().conversation;
  const other = identity
    .registerConversation({
      alias: 'other',
      nativeConversationId: 'native-other',
      profileKey: 'default',
      provider: 'claude',
      stationId: station.id,
    })
    .unwrap().conversation;
  identity
    .bindRuntime({
      authority: 'manage',
      conversationId: recipient.id,
      expectedGeneration: 0,
      nativeConversationId: 'native-recipient',
      profileKey: 'default',
      provider: 'claude',
      rexBlockId: 'block-1',
      stationId: station.id,
    })
    .unwrap();
  const inbox = createInboxStore(identity, inboxDependencies()).unwrap();
  return { identity, inbox, other, path, recipient, sender, station };
};

const deliveryMessage = (
  context: ReturnType<typeof setup>,
  idempotencyKey = 'send-1'
) =>
  context.inbox
    .send({
      activation: 'request_delivery',
      body: 'Please review the diff.',
      idempotencyKey,
      recipientProvider: 'claude',
      recipientReference: 'recipient',
      senderActorId: context.sender.id,
      stationId: context.station.id,
    })
    .unwrap();

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('inbox store', () => {
  test('installs exact migration three without treating a later version as presence', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      identityDependencies()
    ).unwrap();
    const database = identity.databaseConnection();
    database.run(
      "INSERT INTO schema_migrations(version, applied_at) VALUES (4, 'later')"
    );
    expect(createInboxStore(identity).isOk()).toBe(true);
    const versions = database
      .query<{ version: number }, []>(
        'SELECT version FROM schema_migrations ORDER BY version'
      )
      .all()
      .map((row) => row.version);
    expect(versions).toEqual([1, 3, 4]);
    identity.close();
  });

  test('deduplicates the original request before resolving its alias again', () => {
    const context = setup();
    const input: SendMessageInput = {
      body: 'hello',
      idempotencyKey: 'stable-send',
      recipientProvider: 'claude',
      recipientReference: 'recipient',
      senderActorId: context.sender.id,
      stationId: context.station.id,
    };
    const first = context.inbox.send(input).unwrap();
    const database = context.identity.databaseConnection();
    database.run(
      `UPDATE aliases SET conversation_id = ?
       WHERE station_id = ? AND provider = 'claude' AND alias_norm = 'recipient'`,
      [context.other.id, context.station.id]
    );
    expect(context.inbox.send(input).unwrap()).toEqual(first);
    expect(
      errorOf(context.inbox.send({ ...input, body: 'changed' }))
    ).toBeInstanceOf(ConflictError);
    expect(
      errorOf(context.inbox.send({ ...input, recipientReference: 'other' }))
    ).toBeInstanceOf(ConflictError);
    expect(first.recipientActorId).toBe(context.recipient.id);
    expect(first.recipientNativeConversationId).toBe('native-recipient');
    expect(first.recipientBindingGeneration).toBe(1);
    const tooLarge = context.inbox.send({
      ...input,
      body: 'x'.repeat(65_537),
      idempotencyKey: 'too-large',
    });
    expect(errorOf(tooLarge)).toBeInstanceOf(ValidationError);
    context.identity.close();
  });

  test('keeps read, reply, and acknowledgment as distinct recipient facts', () => {
    const context = setup();
    const message = deliveryMessage(context);
    context.inbox
      .recordRead({
        messageId: message.id,
        provenance: { kind: 'native_tool', reference: 'inbox.open/message-1' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    expect(context.inbox.listFacts(message.id).unwrap()).toMatchObject([
      { factType: 'read' },
    ]);
    const denied = context.inbox.acknowledge({
      messageId: message.id,
      provenance: { kind: 'operator', reference: 'wrong actor assertion' },
      recipientActorId: context.sender.id,
    });
    expect(errorOf(denied)).toBeInstanceOf(ConflictError);
    const reply = context.inbox
      .reply({
        body: 'Done; here are the findings.',
        idempotencyKey: 'reply-1',
        messageId: message.id,
        provenance: { kind: 'provider_evidence', reference: 'turn/item-9' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    expect(reply).toMatchObject({
      recipientActorId: context.sender.id,
      replyTo: message.id,
      senderActorId: context.recipient.id,
    });
    expect(
      context.inbox
        .reply({
          body: 'Done; here are the findings.',
          idempotencyKey: 'reply-1',
          messageId: message.id,
          provenance: { kind: 'provider_evidence', reference: 'turn/item-9' },
          recipientActorId: context.recipient.id,
        })
        .unwrap()
    ).toEqual(reply);
    context.inbox
      .acknowledge({
        messageId: message.id,
        provenance: { kind: 'operator', reference: 'recipient confirmed' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    expect(
      context.inbox
        .listFacts(message.id)
        .unwrap()
        .map((fact) => fact.factType)
    ).toEqual(['read', 'reply', 'ack']);
    context.identity.close();
  });

  test('admits a recipient addressed by native conversation id', () => {
    const context = setup();
    const message = context.inbox
      .send({
        body: 'Hello by native id',
        idempotencyKey: 'native-send',
        recipientReference: 'native-recipient',
        senderActorId: context.sender.id,
        stationId: context.station.id,
      })
      .unwrap();
    expect(message).toMatchObject({
      recipientActorId: context.recipient.id,
      recipientNativeConversationId: 'native-recipient',
      recipientProvider: 'claude',
    });
    context.identity.close();
  });

  test('completes a reply when the recipient is on another station', () => {
    const path = temporaryDatabase();
    const ids: Record<IdentityIdKind, string[]> = {
      rs: ['rs_00000000000000000000000001', 'rs_00000000000000000000000002'],
      st: ['st_00000000000000000000000001', 'st_00000000000000000000000002'],
    };
    const identity = openIdentityStore(path, {
      clock: () => '2026-10-26T21:00:00.000Z',
      idGenerator: (kind) => {
        const id = ids[kind].shift();
        if (id === undefined) {
          throw new Error(`No ${kind} test ID remains`);
        }
        return id;
      },
    }).unwrap();
    const studio = identity.ensureStation({ name: 'Studio' }).unwrap();
    const mini = identity.ensureStation({ name: 'Mini' }).unwrap();
    const sender = identity
      .registerConversation({
        alias: 'sender',
        nativeConversationId: 'native-sender',
        profileKey: 'default',
        provider: 'codex',
        stationId: studio.id,
      })
      .unwrap().conversation;
    const recipient = identity
      .registerConversation({
        alias: 'recipient',
        nativeConversationId: 'native-recipient',
        profileKey: 'default',
        provider: 'claude',
        stationId: mini.id,
      })
      .unwrap().conversation;
    const inbox = createInboxStore(identity, inboxDependencies()).unwrap();
    const message = inbox
      .send({
        body: 'Please review the diff.',
        idempotencyKey: 'cross-send',
        recipientReference: recipient.id,
        senderActorId: sender.id,
        stationId: studio.id,
      })
      .unwrap();
    const reply = inbox
      .reply({
        body: 'Done.',
        idempotencyKey: 'cross-reply',
        messageId: message.id,
        provenance: { kind: 'operator', reference: 'recipient replied' },
        recipientActorId: recipient.id,
      })
      .unwrap();
    expect(reply).toMatchObject({
      recipientActorId: sender.id,
      replyTo: message.id,
      senderActorId: recipient.id,
      stationId: mini.id,
    });
    const followUp = inbox
      .reply({
        body: 'Thanks.',
        idempotencyKey: 'cross-reply-2',
        messageId: reply.id,
        provenance: { kind: 'operator', reference: 'sender replied' },
        recipientActorId: sender.id,
      })
      .unwrap();
    expect(followUp).toMatchObject({
      recipientActorId: recipient.id,
      replyTo: reply.id,
      senderActorId: sender.id,
      stationId: studio.id,
    });
    identity.close();
  });

  test('rejects reply linkage through public send without reply provenance', () => {
    const context = setup();
    const original = deliveryMessage(context);
    const bypassInput = {
      body: 'Unproven reply',
      idempotencyKey: 'reply-bypass',
      recipientReference: context.sender.id,
      replyTo: original.id,
      senderActorId: context.recipient.id,
      stationId: context.station.id,
    };

    expect(errorOf(context.inbox.send(bypassInput))).toBeInstanceOf(
      ValidationError
    );
    expect(context.inbox.listInbox(context.sender.id).unwrap()).toEqual([]);
    expect(context.inbox.listFacts(original.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test('fences stale targets and grants submission exactly once', () => {
    const context = setup();
    const staleMessage = deliveryMessage(context);
    context.identity
      .bindRuntime({
        authority: 'manage',
        conversationId: context.recipient.id,
        expectedGeneration: 1,
        nativeConversationId: 'native-recipient',
        profileKey: 'default',
        provider: 'claude',
        rexBlockId: 'block-2',
        stationId: context.station.id,
      })
      .unwrap();
    expect(
      errorOf(
        context.inbox.reserveAttempt({
          idempotencyKey: 'attempt-stale',
          messageId: staleMessage.id,
          scope: 'delivery-worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    const currentMessage = context.inbox
      .send({
        activation: 'request_delivery',
        body: 'Current target',
        idempotencyKey: 'send-current',
        recipientReference: 'recipient',
        senderActorId: context.sender.id,
        stationId: context.station.id,
      })
      .unwrap();
    const reserved = context.inbox
      .reserveAttempt({
        idempotencyKey: 'attempt-current',
        messageId: currentMessage.id,
        scope: 'delivery-worker',
      })
      .unwrap();
    expect(
      context.inbox
        .reserveAttempt({
          idempotencyKey: 'attempt-current',
          messageId: currentMessage.id,
          scope: 'delivery-worker',
        })
        .unwrap()
    ).toEqual(reserved);
    expect(context.inbox.beginSubmission(reserved.id).unwrap()).toMatchObject({
      status: 'submitting',
    });
    expect(errorOf(context.inbox.beginSubmission(reserved.id))).toBeInstanceOf(
      ConflictError
    );
    context.identity.close();
  });

  test('rechecks the frozen managed target immediately before submission', () => {
    const context = setup();
    const message = deliveryMessage(context);
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'reserved-before-rebind',
        messageId: message.id,
        scope: 'delivery-worker',
      })
      .unwrap();
    context.identity
      .bindRuntime({
        authority: 'observe',
        conversationId: context.recipient.id,
        expectedGeneration: 1,
        nativeConversationId: 'native-recipient',
        profileKey: 'default',
        provider: 'claude',
        rexBlockId: 'block-2',
        stationId: context.station.id,
      })
      .unwrap();

    expect(errorOf(context.inbox.beginSubmission(attempt.id))).toBeInstanceOf(
      ConflictError
    );
    expect(context.inbox.getAttempt(attempt.id).unwrap()).toMatchObject({
      bindingGeneration: 1,
      status: 'reserved',
    });
    context.identity.close();
  });

  test('refuses reservation after recipient read, acknowledgment, or reply evidence', () => {
    const context = setup();
    for (const factType of consumptionFactTypes) {
      const message = deliveryMessage(context, `send-before-${factType}`);
      const provenance: EvidenceProvenance = {
        kind: 'native_tool',
        reference: `${factType}-before-reserve`,
      };
      if (factType === 'read') {
        context.inbox
          .recordRead({
            messageId: message.id,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      } else if (factType === 'ack') {
        context.inbox
          .acknowledge({
            messageId: message.id,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      } else {
        context.inbox
          .reply({
            body: 'Already handled',
            idempotencyKey: 'reply-before-reserve',
            messageId: message.id,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      }
      expect(
        errorOf(
          context.inbox.reserveAttempt({
            idempotencyKey: `attempt-after-${factType}`,
            messageId: message.id,
            scope: 'worker',
          })
        )
      ).toBeInstanceOf(ConflictError);
      expect(context.inbox.listAttempts(message.id).unwrap()).toEqual([]);
    }
    context.identity.close();
  });

  test('keeps reservations inspectable when recipient facts arrive before submission', () => {
    const context = setup();
    const reservations: DeliveryAttempt[] = [];
    for (const factType of consumptionFactTypes) {
      const message = deliveryMessage(context, `send-after-${factType}`);
      const attempt = context.inbox
        .reserveAttempt({
          idempotencyKey: `attempt-before-${factType}`,
          messageId: message.id,
          scope: 'worker',
        })
        .unwrap();
      const provenance: EvidenceProvenance = {
        kind: 'native_tool',
        reference: `${factType}-after-reserve`,
      };
      if (factType === 'read') {
        context.inbox
          .recordRead({
            messageId: message.id,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      } else if (factType === 'ack') {
        context.inbox
          .acknowledge({
            messageId: message.id,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      } else {
        context.inbox
          .reply({
            body: 'Already handled',
            idempotencyKey: 'reply-after-reserve',
            messageId: message.id,
            provenance,
            recipientActorId: context.recipient.id,
          })
          .unwrap();
      }
      expect(errorOf(context.inbox.beginSubmission(attempt.id))).toBeInstanceOf(
        ConflictError
      );
      expect(context.inbox.getAttempt(attempt.id).unwrap().status).toBe(
        'reserved'
      );
      reservations.push(attempt);
    }
    context.identity.close();

    const reopenedIdentity = openIdentityStore(
      context.path,
      identityDependencies()
    ).unwrap();
    const reopened = new InboxStore(reopenedIdentity, inboxDependencies());
    for (const attempt of reservations) {
      expect(errorOf(reopened.beginSubmission(attempt.id))).toBeInstanceOf(
        ConflictError
      );
      expect(reopened.getAttempt(attempt.id).unwrap().status).toBe('reserved');
    }
    reopenedIdentity.close();
  });

  test('does not allow operator retry after recipient consumption evidence', () => {
    const context = setup();
    const message = deliveryMessage(context);
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'attempt-before-read',
        messageId: message.id,
        scope: 'worker',
      })
      .unwrap();
    context.inbox.beginSubmission(attempt.id).unwrap();
    context.inbox
      .recordUnknown({
        attemptId: attempt.id,
        reason: 'provider_result_unavailable',
      })
      .unwrap();
    context.inbox
      .recordRead({
        messageId: message.id,
        provenance: { kind: 'native_tool', reference: 'recipient-read' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();

    expect(
      errorOf(
        context.inbox.allowOperatorRetry({
          attemptId: attempt.id,
          provenance: { kind: 'operator', reference: 'force-retry' },
        })
      )
    ).toBeInstanceOf(ConflictError);
    expect(
      context.inbox.listAttemptEvidence({ attemptId: attempt.id }).unwrap()
        .retryDisposition
    ).toBeNull();
    context.identity.close();
  });

  test('preserves uncertain submission through restart and requires explicit reconciliation', () => {
    const path = temporaryDatabase();
    const identity = openIdentityStore(path, identityDependencies()).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const sender = identity
      .registerConversation({
        nativeConversationId: 'sender',
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      })
      .unwrap().conversation;
    const recipient = identity
      .registerConversation({
        alias: 'recipient',
        nativeConversationId: 'recipient',
        profileKey: 'default',
        provider: 'claude',
        stationId: station.id,
      })
      .unwrap().conversation;
    identity
      .bindRuntime({
        authority: 'manage',
        conversationId: recipient.id,
        expectedGeneration: 0,
        nativeConversationId: 'recipient',
        profileKey: 'default',
        provider: 'claude',
        stationId: station.id,
      })
      .unwrap();
    const dependencies = inboxDependencies();
    const first = new InboxStore(identity, dependencies);
    const message = first
      .send({
        activation: 'request_delivery',
        body: 'deliver once',
        idempotencyKey: 'message',
        recipientReference: 'recipient',
        senderActorId: sender.id,
        stationId: station.id,
      })
      .unwrap();
    const attempt = first
      .reserveAttempt({
        idempotencyKey: 'attempt',
        messageId: message.id,
        scope: 'worker',
      })
      .unwrap();
    first.beginSubmission(attempt.id).unwrap();
    first
      .recordUnknown({
        attemptId: attempt.id,
        reason: 'provider_result_unavailable',
      })
      .unwrap();
    const reopened = new InboxStore(identity, dependencies);
    expect(reopened.getAttempt(attempt.id).unwrap().status).toBe('unknown');
    expect(
      errorOf(
        reopened.reserveAttempt({
          idempotencyKey: 'second',
          messageId: message.id,
          scope: 'worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    reopened
      .reconcile({
        attemptId: attempt.id,
        provenance: {
          kind: 'provider_evidence',
          reference: 'first bounded lookup remained inconclusive',
        },
        result: 'unknown',
      })
      .unwrap();
    expect(
      errorOf(
        reopened.reserveAttempt({
          idempotencyKey: 'second',
          messageId: message.id,
          scope: 'worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    reopened
      .reconcile({
        attemptId: attempt.id,
        provenance: {
          kind: 'native_tool',
          reference: 'later native lookup proved no consumption',
        },
        result: 'not_consumed',
      })
      .unwrap();
    expect(
      errorOf(
        reopened.reconcile({
          attemptId: attempt.id,
          provenance: {
            kind: 'provider_evidence',
            reference: 'contradictory late report',
          },
          result: 'consumed',
        })
      )
    ).toBeInstanceOf(ConflictError);
    expect(
      identity
        .databaseConnection()
        .query<{ count: number }, [string]>(
          'SELECT count(*) AS count FROM inbox_attempt_reconciliations WHERE attempt_id = ?'
        )
        .get(attempt.id)
    ).toEqual({ count: 2 });
    const firstEvidencePage = reopened
      .listAttemptEvidence({ attemptId: attempt.id, limit: 1 })
      .unwrap();
    expect(firstEvidencePage).toMatchObject({
      attemptId: attempt.id,
      reconciliations: [{ result: 'unknown' }],
      retryDisposition: null,
    });
    expect(firstEvidencePage.nextAfterReconciliationId).not.toBeNull();
    expect(
      reopened
        .listAttemptEvidence({
          afterReconciliationId:
            firstEvidencePage.nextAfterReconciliationId ?? 0,
          attemptId: attempt.id,
          limit: 1,
        })
        .unwrap()
    ).toMatchObject({
      nextAfterReconciliationId: null,
      reconciliations: [{ result: 'not_consumed' }],
      retryDisposition: null,
    });
    expect(
      errorOf(
        reopened.listAttemptEvidence({ attemptId: attempt.id, limit: 201 })
      )
    ).toBeInstanceOf(ValidationError);
    expect(
      reopened
        .reserveAttempt({
          idempotencyKey: 'second',
          messageId: message.id,
          scope: 'worker',
        })
        .unwrap()
    ).toMatchObject({ status: 'reserved' });
    identity.close();
  });

  test('rejects a reconciliation cursor owned by another attempt', () => {
    const context = setup();
    const firstMessage = deliveryMessage(context);
    const secondMessage = context.inbox
      .send({
        activation: 'request_delivery',
        body: 'Second delivery',
        idempotencyKey: 'send-2',
        recipientReference: 'recipient',
        senderActorId: context.sender.id,
        stationId: context.station.id,
      })
      .unwrap();
    const firstAttempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'attempt-a',
        messageId: firstMessage.id,
        scope: 'worker',
      })
      .unwrap();
    context.inbox.beginSubmission(firstAttempt.id).unwrap();
    context.inbox
      .recordUnknown({
        attemptId: firstAttempt.id,
        reason: 'provider_result_unavailable',
      })
      .unwrap();
    context.inbox
      .reconcile({
        attemptId: firstAttempt.id,
        provenance: { kind: 'provider_evidence', reference: 'a-unknown' },
        result: 'unknown',
      })
      .unwrap();

    const secondAttempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'attempt-b',
        messageId: secondMessage.id,
        scope: 'worker',
      })
      .unwrap();
    context.inbox.beginSubmission(secondAttempt.id).unwrap();
    context.inbox
      .recordUnknown({
        attemptId: secondAttempt.id,
        reason: 'provider_result_unavailable',
      })
      .unwrap();
    context.inbox
      .reconcile({
        attemptId: secondAttempt.id,
        provenance: { kind: 'provider_evidence', reference: 'b-unknown' },
        result: 'unknown',
      })
      .unwrap();
    const foreignCursor = context.inbox
      .listAttemptEvidence({ attemptId: secondAttempt.id })
      .unwrap().reconciliations[0]?.id;
    expect(foreignCursor).toBeDefined();
    if (foreignCursor === undefined) {
      return;
    }
    context.inbox
      .reconcile({
        attemptId: firstAttempt.id,
        provenance: { kind: 'native_tool', reference: 'a-not-consumed' },
        result: 'not_consumed',
      })
      .unwrap();

    expect(
      errorOf(
        context.inbox.listAttemptEvidence({
          afterReconciliationId: foreignCursor,
          attemptId: firstAttempt.id,
        })
      )
    ).toBeInstanceOf(ValidationError);
    expect(
      context.inbox
        .listAttemptEvidence({
          afterReconciliationId: foreignCursor - 1,
          attemptId: firstAttempt.id,
        })
        .unwrap()
        .reconciliations.map((entry) => entry.result)
    ).toEqual(['not_consumed']);
    context.identity.close();
  });

  test('holds unknown outcomes until an explicit operator retry disposition', () => {
    const context = setup();
    const message = deliveryMessage(context);
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'attempt-1',
        messageId: message.id,
        scope: 'worker',
      })
      .unwrap();
    context.inbox.beginSubmission(attempt.id).unwrap();
    context.inbox
      .recordUnknown({
        attemptId: attempt.id,
        reason: 'provider_result_unavailable',
      })
      .unwrap();
    expect(
      errorOf(
        context.inbox.reserveAttempt({
          idempotencyKey: 'attempt-2',
          messageId: message.id,
          scope: 'worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    context.inbox
      .allowOperatorRetry({
        attemptId: attempt.id,
        provenance: { kind: 'operator', reference: 'checked native history' },
      })
      .unwrap();
    expect(
      context.inbox
        .reserveAttempt({
          idempotencyKey: 'attempt-2',
          messageId: message.id,
          scope: 'worker',
        })
        .unwrap()
    ).toMatchObject({ status: 'reserved' });
    expect(context.inbox.listFacts(message.id).unwrap()).toEqual([]);
    context.identity.close();
  });

  test('keeps provider acceptance and native consumption separate from acknowledgment', () => {
    const context = setup();
    const message = deliveryMessage(context);
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'accepted-attempt',
        messageId: message.id,
        scope: 'worker',
      })
      .unwrap();
    context.inbox.beginSubmission(attempt.id).unwrap();
    context.inbox
      .recordAcceptedPending({
        attemptId: attempt.id,
        receiptId: 'provider-receipt-1',
      })
      .unwrap();
    context.inbox
      .reconcile({
        attemptId: attempt.id,
        provenance: {
          kind: 'native_tool',
          reference: 'native history contains request',
        },
        result: 'consumed',
      })
      .unwrap();
    expect(context.inbox.getAttempt(attempt.id).unwrap().status).toBe(
      'accepted_pending'
    );
    expect(
      errorOf(
        context.inbox.allowOperatorRetry({
          attemptId: attempt.id,
          provenance: {
            kind: 'operator',
            reference: 'operator requested duplicate delivery',
          },
        })
      )
    ).toBeInstanceOf(ConflictError);
    expect(
      context.identity
        .databaseConnection()
        .query<{ count: number }, [string]>(
          'SELECT count(*) AS count FROM inbox_retry_dispositions WHERE attempt_id = ?'
        )
        .get(attempt.id)
    ).toEqual({ count: 0 });
    expect(context.inbox.listFacts(message.id).unwrap()).toEqual([]);
    expect(
      errorOf(
        context.inbox.reserveAttempt({
          idempotencyKey: 'held-attempt',
          messageId: message.id,
          scope: 'worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    context.identity.close();

    const reopenedIdentity = openIdentityStore(
      context.path,
      identityDependencies()
    ).unwrap();
    const reopened = new InboxStore(reopenedIdentity, inboxDependencies());
    expect(
      reopened.listAttemptEvidence({ attemptId: attempt.id }).unwrap()
    ).toMatchObject({
      attemptId: attempt.id,
      nextAfterReconciliationId: null,
      reconciliations: [
        {
          provenance: {
            kind: 'native_tool',
            reference: 'native history contains request',
          },
          result: 'consumed',
        },
      ],
      retryDisposition: null,
    });
    expect(
      errorOf(
        reopened.reserveAttempt({
          idempotencyKey: 'held-after-reopen',
          messageId: message.id,
          scope: 'worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    reopenedIdentity.close();
  });

  test('restores the terminal consumed hold when reconciliation follows retry disposition', () => {
    const context = setup();
    const message = deliveryMessage(context);
    const attempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'accepted-attempt',
        messageId: message.id,
        scope: 'worker',
      })
      .unwrap();
    context.inbox.beginSubmission(attempt.id).unwrap();
    context.inbox
      .recordAcceptedPending({
        attemptId: attempt.id,
        receiptId: 'provider-receipt-1',
      })
      .unwrap();
    context.inbox
      .allowOperatorRetry({
        attemptId: attempt.id,
        provenance: {
          kind: 'operator',
          reference: 'retry allowed before native evidence arrived',
        },
      })
      .unwrap();
    const retryAttempt = context.inbox
      .reserveAttempt({
        idempotencyKey: 'reserved-before-consumption',
        messageId: message.id,
        scope: 'worker',
      })
      .unwrap();
    context.inbox
      .reconcile({
        attemptId: attempt.id,
        provenance: {
          kind: 'native_tool',
          reference: 'later native history proves consumption',
        },
        result: 'consumed',
      })
      .unwrap();

    expect(
      errorOf(context.inbox.beginSubmission(retryAttempt.id))
    ).toBeInstanceOf(ConflictError);
    expect(context.inbox.getAttempt(retryAttempt.id).unwrap().status).toBe(
      'reserved'
    );
    expect(
      errorOf(
        context.inbox.reserveAttempt({
          idempotencyKey: 'blocked-after-consumption',
          messageId: message.id,
          scope: 'worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    context.identity.close();

    const reopenedIdentity = openIdentityStore(
      context.path,
      identityDependencies()
    ).unwrap();
    const reopened = new InboxStore(reopenedIdentity, inboxDependencies());
    expect(errorOf(reopened.beginSubmission(retryAttempt.id))).toBeInstanceOf(
      ConflictError
    );
    expect(reopened.getAttempt(retryAttempt.id).unwrap().status).toBe(
      'reserved'
    );
    expect(
      reopened.listAttemptEvidence({ attemptId: attempt.id }).unwrap()
    ).toMatchObject({
      reconciliations: [{ result: 'consumed' }],
      retryDisposition: {
        provenance: {
          kind: 'operator',
          reference: 'retry allowed before native evidence arrived',
        },
      },
    });
    expect(
      errorOf(
        reopened.reserveAttempt({
          idempotencyKey: 'still-blocked-after-reopen',
          messageId: message.id,
          scope: 'worker',
        })
      )
    ).toBeInstanceOf(ConflictError);
    reopenedIdentity.close();
  });
});
