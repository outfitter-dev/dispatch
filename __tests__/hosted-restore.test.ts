import { expect, test } from 'bun:test';

import { hostIntentDigest } from '../src/hosted/host-queue.js';
import { setup } from './local-correspondence-fixture.js';

test('a host restored to just before submission never submits the same work again', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    await context.adapter.admit(envelope);
    const restore = context.backUpHost();
    await context.adapter.flush();
    const recorded = context.inspect(id).providerReceipt;
    expect(recorded?.state).toBe('accepted');

    const restored = restore();
    await restored.flush();
    await restored.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(restored.inspect(id)).toMatchObject({
      providerState: 'accepted',
      receiptUploaded: true,
      state: 'complete',
    });
    expect(context.inspect(id).providerReceipt).toEqual(recorded);

    // The original message ID survived the restore, so a reply still returns.
    const { localMessageId } = recorded ?? { localMessageId: '' };
    context.inbox
      .reply({
        body: 'late reply',
        idempotencyKey: 'late-reply',
        messageId: localMessageId,
        provenance: { kind: 'native_tool', reference: 'test-worker' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    await restored.flush();
    expect(context.inspect(id).reply?.body).toBe('late reply');
  } finally {
    context.close();
  }
});

test('a host restored before a result was uploaded reports it as unknown and holds the recipient', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    await context.adapter.admit(envelope);
    const restore = context.backUpHost();
    context.controls.receiptFailures = 1;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt).toBeNull();

    const restored = restore();
    await restored.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt?.state).toBe('unknown');
    const next = await restored.admit(context.request('B'));
    expect(next.state).toBe('held');
  } finally {
    context.close();
  }
});

test('a host restored to before admission does not repeat redelivered work', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    const restore = context.backUpHost();
    await context.adapter.admit(envelope);
    context.controls.receiptFailures = 1;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);

    const restored = restore();
    const [redelivered] = context.pending();
    if (!redelivered) {
      throw new Error('missing_redelivery');
    }
    await restored.admit(redelivered);
    await restored.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt?.state).toBe('unknown');
  } finally {
    context.close();
  }
});

test('an unreachable gateway delays submission without ending the work', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    await context.adapter.admit(envelope);
    context.controls.claimUnavailable = true;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
    expect(context.adapter.inspect(id)).toMatchObject({
      lastError: 'recovery_pending',
      providerState: null,
      state: 'admitted',
    });
    context.controls.claimUnavailable = false;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt?.state).toBe('accepted');
  } finally {
    context.close();
  }
});

test('a restored gateway gets back results the host had already uploaded', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    const restore = context.backUpRemote();
    const admission = await context.adapter.admit(envelope);
    await context.adapter.flush();
    context.inbox
      .reply({
        body: 'finished',
        idempotencyKey: 'reply',
        messageId: admission.localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'test-worker' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    await context.adapter.flush();
    const before = context.inspect(id);
    expect(before.reply?.body).toBe('finished');

    restore();
    expect(context.inspect(id).providerReceipt).toBeNull();
    // The target may have moved on since the work was submitted.
    context.controls.reserveDenied = true;
    const [redelivered] = context.pending();
    if (!redelivered) {
      throw new Error('missing_redelivery');
    }
    expect(await context.adapter.admit(redelivered)).toEqual(admission);
    await context.adapter.flush();
    const after = context.inspect(id);
    expect(after.providerReceipt).toEqual(before.providerReceipt);
    expect(after.reply).toEqual(before.reply);
    expect(context.controls.nativeCalls).toBe(1);
  } finally {
    context.close();
  }
});

test('a lost claim answer is asked for again by the same process and submits once', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    await context.adapter.admit(envelope);
    context.controls.claimAnswerLost = true;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
    await context.adapter.flush();
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt?.state).toBe('accepted');
  } finally {
    context.close();
  }
});

test('a restored host settles earlier work that its recipient already answered', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    const { localMessageId } = await context.adapter.admit(envelope);
    const restore = context.backUpHost();
    await context.adapter.flush();
    const restored = restore();
    context.inbox
      .reply({
        body: 'answered first',
        idempotencyKey: 'answered-first',
        messageId: localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'test-worker' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    await restored.flush();
    await restored.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt?.state).toBe('accepted');
    expect(context.inspect(id).reply?.body).toBe('answered first');
  } finally {
    context.close();
  }
});

test('a restored host reports earlier work to an archived recipient as unknown', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    await context.adapter.admit(envelope);
    const restore = context.backUpHost();
    context.controls.receiptFailures = 1;
    await context.adapter.flush();
    const restored = restore();
    context.identity
      .archiveConversation({ conversationId: context.recipient.id })
      .unwrap();
    await restored.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt?.state).toBe('unknown');
  } finally {
    context.close();
  }
});

test('work held behind an uncertain operation is not reported as uncertain after a restore', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    const second = context.request('B');
    await context.adapter.admit(first);
    await context.adapter.admit(second);
    const restore = context.backUpHost();
    context.controls.nativeThrowRemaining = 1;
    await context.adapter.flush();
    await restore().flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(first.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
    expect(context.inspect(second.receipt.id).providerReceipt).toBeNull();
  } finally {
    context.close();
  }
});

test('later work waits while earlier work for its recipient cannot claim', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    const second = context.request('B');
    await context.adapter.admit(first);
    await context.adapter.admit(second);
    context.controls.claimFailures = 1;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(2);
  } finally {
    context.close();
  }
});

test('work submitted behind an uncertain operation is still recovered after a restore', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    const second = context.request('B');
    await context.adapter.admit(first);
    const { localMessageId } = await context.adapter.admit(second);
    const restore = context.backUpHost();
    context.controls.receiptFailures = 1;
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(2);
    const restored = restore();
    await restored.flush();
    context.inbox
      .reply({
        body: 'second answer',
        idempotencyKey: 'second-answer',
        messageId: localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'test-worker' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    await restored.flush();
    expect(context.controls.nativeCalls).toBe(2);
    expect(context.inspect(first.receipt.id).providerReceipt?.state).toBe(
      'unknown'
    );
    expect(context.inspect(second.receipt.id).reply?.body).toBe(
      'second answer'
    );
  } finally {
    context.close();
  }
});

test('a ledger copied during submission takes over the recorded result', async () => {
  const context = setup();
  try {
    const envelope = context.request('A');
    const { id } = envelope.receipt;
    const { localMessageId } = await context.adapter.admit(envelope);
    let restore = context.backUpHost();
    context.controls.duringNative = () => {
      restore = context.backUpHost();
    };
    await context.adapter.flush();
    const restored = restore();
    expect(restored.inspect(id)?.state).toBe('submitting');
    await restored.flush();
    context.inbox
      .reply({
        body: 'finished',
        idempotencyKey: 'finished',
        messageId: localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'test-worker' },
        recipientActorId: context.recipient.id,
      })
      .unwrap();
    await restored.flush();
    expect(context.controls.nativeCalls).toBe(1);
    expect(context.inspect(id).providerReceipt?.state).toBe('accepted');
    expect(context.inspect(id).reply?.body).toBe('finished');
  } finally {
    context.close();
  }
});

test('later work runs after an interrupted operation whose claim check failed once', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    const second = context.request('B');
    await context.adapter.admit(first);
    await context.adapter.admit(second);
    // The process ended after it started the first operation, before the provider call.
    context.identity
      .databaseConnection()
      .run(
        "UPDATE hosted_local_correspondence SET state='submitting' WHERE operation_id=?",
        [first.receipt.id]
      );
    const restarted = context.reopen();
    context.controls.claimFailures = 1;
    await restarted.flush();
    expect(context.controls.nativeCalls).toBe(0);
    await restarted.flush();
    expect(context.inspect(first.receipt.id).providerReceipt?.state).toBe(
      'rejected'
    );
    expect(context.inspect(second.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
  } finally {
    context.close();
  }
});

test('a recipient keeps its order when the next work is in a later page', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    const second = context.request('B');
    await context.adapter.admit(first);
    await context.adapter.admit(second);
    // Retired rows are excluded from pagination. Give each settled filler
    // its own valid intent so it cannot consume the fault meant for the first claim.
    const database = context.identity.databaseConnection();
    const insert = database.query(
      `INSERT INTO hosted_local_correspondence(scope,operation_id,digest,envelope,admission,recipient_id,state,rejection_uploaded)
       SELECT scope,?,?,?,admission,'other','held',1
       FROM hosted_local_correspondence WHERE operation_id=?`
    );
    database
      .transaction(() => {
        for (let n = 0; n < 99; n += 1) {
          const id = `filler-${n}`;
          const filler = { ...first, receipt: { ...first.receipt, id } };
          insert.run(
            id,
            hostIntentDigest(filler),
            JSON.stringify(filler),
            first.receipt.id
          );
        }
      })
      .immediate();
    database.run(
      'UPDATE hosted_local_correspondence SET rowid=rowid+1000 WHERE operation_id IN (?,?)',
      [first.receipt.id, second.receipt.id]
    );
    context.controls.claimFailures = 1;
    await context.adapter.flush();
    expect(context.adapter.inspect(first.receipt.id)?.lastError).toBe(
      'recovery_pending'
    );
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
    await context.adapter.flush();
    expect(context.inspect(first.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
  } finally {
    context.close();
  }
});

test('later work waits when earlier work fails locally after its claim', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    const second = context.request('B');
    await context.adapter.admit(first);
    await context.adapter.admit(second);
    const database = context.identity.databaseConnection();
    database.run(`CREATE TRIGGER fail_start BEFORE UPDATE OF state ON hosted_local_correspondence
      WHEN NEW.state='submitting' AND NEW.operation_id='${first.receipt.id}'
      BEGIN SELECT RAISE(ABORT,'disk'); END`);
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
    database.run('DROP TRIGGER fail_start');
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(2);
  } finally {
    context.close();
  }
});

test('work that can never be read does not block its recipient', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    await context.adapter.admit(first);
    await context.adapter.admit(context.request('B'));
    context.identity
      .databaseConnection()
      .run(
        "UPDATE hosted_local_correspondence SET envelope='{}' WHERE operation_id=?",
        [first.receipt.id]
      );
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(1);
  } finally {
    context.close();
  }
});

test('interrupted work settles without its saved envelope', async () => {
  const context = setup();
  try {
    const first = context.request('A');
    await context.adapter.admit(first);
    context.identity
      .databaseConnection()
      .run(
        "UPDATE hosted_local_correspondence SET state='submitting', envelope='{}' WHERE operation_id=?",
        [first.receipt.id]
      );
    await context.adapter.flush();
    expect(context.controls.nativeCalls).toBe(0);
    expect(context.inspect(first.receipt.id).providerReceipt?.state).toBe(
      'rejected'
    );
    expect(
      context.identity
        .databaseConnection()
        .query(
          'SELECT receipt IS NOT NULL AS settled FROM hosted_local_correspondence WHERE operation_id=?'
        )
        .get(first.receipt.id)
    ).toEqual({ settled: 1 });
  } finally {
    context.close();
  }
});
