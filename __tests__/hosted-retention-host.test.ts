import { expect, test } from 'bun:test';
import { setup } from './local-correspondence-fixture.js';

test.each(['{', ''])(
  'redelivery with damaged cache %j recovers a receipt without repeating the call',
  async (damaged) => {
    const f = setup();
    try {
      const message = f.request('A');
      const { id } = message.receipt;
      const reset = f.backUpRemote();
      const prior = await f.adapter.admit(message);
      await f.adapter.flush();
      const receipt = f.inspect(id).providerReceipt;
      expect(receipt?.state).toBe('accepted');
      reset();
      f.database.run(
        'UPDATE hosted_local_correspondence SET envelope=? WHERE operation_id=?',
        [damaged, id]
      );
      const local = f.reopen();
      expect(await local.admit(message)).toEqual(prior);
      await local.flush();
      expect(f.inspect(id).providerReceipt).toEqual(receipt);
      expect(local.inspect(id)?.receiptUploaded).toBe(true);
      expect(f.controls.nativeCalls).toBe(1);
      const next = f.request('B');
      await local.admit(next);
      await local.flush();
      expect(f.inspect(next.receipt.id).providerReceipt?.state).toBe(
        'accepted'
      );
      expect(f.controls.nativeCalls).toBe(2);
    } finally {
      f.close();
    }
  }
);

test.each(['{}', ''])(
  'a backup with cache %j still checks a spent claim before releasing its recipient',
  async (damaged) => {
    const f = setup();
    try {
      const message = f.request('A');
      const { id } = message.receipt;
      await f.adapter.admit(message);
      const restore = f.backUpHost();
      await f.adapter.flush();
      f.expireResults();
      const local = restore();
      f.database.run(
        'UPDATE hosted_local_correspondence SET envelope=? WHERE operation_id=?',
        [damaged, id]
      );
      await local.flush();
      expect(local.inspect(id)).toMatchObject({
        lastError: 'result_expired',
        providerState: 'unknown',
        state: 'complete',
      });
      const sibling = await local.admit(f.request('B'));
      expect(sibling.state).toBe('held');
      expect(f.controls.nativeCalls).toBe(1);
    } finally {
      f.close();
    }
  }
);

test('a backup before native invocation cannot disprove a still-live spent claim with a lost receipt', async () => {
  const f = setup();
  try {
    const message = f.request('A');
    const { id } = message.receipt;
    await f.adapter.admit(message);
    let restore = f.backUpHost();
    f.controls.duringAuthorization = () => {
      if (f.controls.authorizationCalls === 1) {
        restore = f.backUpHost();
      }
    };
    f.controls.receiptFailures = 1;
    await f.adapter.flush();
    expect(f.controls.nativeCalls).toBe(1);
    expect(f.inspect(id).providerReceipt).toBeNull();
    const local = restore();
    expect(local.inspect(id)?.state).toBe('submitting');
    await local.flush();
    expect(f.inspect(id).providerReceipt?.state).toBe('unknown');
    const later = await local.admit(f.request('B'));
    expect(later.state).toBe('held');
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    f.close();
  }
});

test('a host restored after result expiry sees a spent claim as unknown and holds the same recipient', async () => {
  const f = setup();
  try {
    const item = f.request('A');
    await f.adapter.admit(item);
    const restore = f.backUpHost();
    f.controls.receiptFailures = 1;
    await f.adapter.flush();
    expect(f.controls.nativeCalls).toBe(1);
    expect(f.expireResults()).toBe(1);
    const restored = restore();
    await restored.flush();
    await restored.flush();
    expect(restored.inspect(item.receipt.id)).toMatchObject({
      lastError: 'result_expired',
      providerState: 'unknown',
      state: 'complete',
    });
    const held = await restored.admit(f.request('B'));
    expect(held.state).toBe('held');
    expect(f.controls.uploadAttempts).toBe(1);
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    f.close();
  }
});

test('a lost reply ACK stops uploading after expiry and leaves local inbox evidence intact', async () => {
  const f = setup();
  try {
    const item = f.request('A', 'remote-body');
    const admitted = await f.adapter.admit(item);
    await f.adapter.flush();
    f.inbox
      .reply({
        body: 'private-local-reply',
        idempotencyKey: 'reply',
        messageId: admitted.localMessageId ?? '',
        provenance: { kind: 'native_tool', reference: 'synthetic' },
        recipientActorId: f.recipient.id,
      })
      .unwrap();
    f.controls.replyAnswerLost = true;
    await f.adapter.flush();
    expect(f.controls.replyAttempts).toBe(1);
    expect(f.expireResults()).toBe(1);
    const restarted = f.reopen();
    await restarted.flush();
    await restarted.flush();
    expect(f.controls.replyAttempts).toBe(1);
    expect(restarted.inspect(item.receipt.id)).toMatchObject({
      lastError: 'result_expired',
      providerState: 'accepted',
      replyUploaded: false,
    });
    const row = JSON.stringify(
      f.database
        .query('SELECT envelope,reply FROM hosted_local_correspondence')
        .get()
    );
    expect(row).not.toContain('remote-body');
    expect(row).not.toContain('private-local-reply');
    expect(f.inbox.listInbox(f.senders.A.id).unwrap()[0]?.body).toBe(
      'private-local-reply'
    );
    const next = f.request('B');
    await restarted.admit(next);
    await restarted.flush();
    expect(f.controls.nativeCalls).toBe(2);
    expect(f.inspect(next.receipt.id).providerReceipt?.state).toBe('accepted');
  } finally {
    f.close();
  }
});

test('a never-claimed expired delivery retires without treating a refusal as a provider submission', async () => {
  const f = setup();
  try {
    const message = f.request('A');
    await f.adapter.admit(message);
    f.expireResults();
    await f.adapter.flush();
    await f.adapter.flush();
    expect(f.controls.nativeCalls).toBe(0);
    expect(f.adapter.inspect(message.receipt.id)).toMatchObject({
      lastError: 'result_expired',
      providerState: null,
      state: 'held',
    });
    const after = await f.adapter.admit(f.request('B'));
    expect(after.state).toBe('admitted');
  } finally {
    f.close();
  }
});

test('a backup mid-authorization cannot turn an expired spent claim into rejection', async () => {
  const f = setup();
  try {
    const message = f.request('A');
    await f.adapter.admit(message);
    const saved: ReturnType<typeof f.backUpHost>[] = [];
    f.controls.duringAuthorization = () => {
      if (saved.length === 0) {
        saved.push(f.backUpHost());
      }
    };
    await f.adapter.flush();
    expect(f.inspect(message.receipt.id).providerReceipt?.state).toBe(
      'accepted'
    );
    expect(f.expireResults()).toBe(1);
    const restore = saved.at(0);
    if (!restore) {
      throw new Error('missing backup');
    }
    const restored = restore();
    expect(restored.inspect(message.receipt.id)?.state).toBe('submitting');
    await restored.flush();
    expect(restored.inspect(message.receipt.id)?.providerState).toBe('unknown');
    const next = await restored.admit(f.request('B'));
    expect(next.state).toBe('held');
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    f.close();
  }
});

for (const skew of ['fast', 'slow']) {
  test(`only gateway-confirmed expiry retires a reply with a ${skew} host clock`, async () => {
    const f = setup();
    try {
      const message = f.request('A');
      const { id } = message.receipt;
      const admitted = await f.adapter.admit(message);
      await f.adapter.flush();
      f.inbox
        .reply({
          body: 'clock reply',
          idempotencyKey: 'clock-reply',
          messageId: admitted.localMessageId ?? '',
          provenance: { kind: 'native_tool', reference: 'test' },
          recipientActorId: f.recipient.id,
        })
        .unwrap();
      if (skew === 'fast') {
        f.controls.hostClock = 86_460_000;
        f.controls.claimUnavailable = true;
        await f.adapter.flush();
        expect(f.adapter.inspect(id)?.lastError).not.toBe('result_expired');
        f.controls.claimUnavailable = false;
        await f.adapter.flush();
        expect(f.inspect(id).reply?.body).toBe('clock reply');
        expect(f.controls.replyAttempts).toBe(1);
      } else {
        f.controls.hostClock = -60_000;
        f.expireResults();
        await f.adapter.flush();
        await f.adapter.flush();
        expect(f.controls.replyAttempts).toBe(0);
        expect(f.adapter.inspect(id)?.lastError).toBe('result_expired');
      }
      expect(f.controls.nativeCalls).toBe(1);
    } finally {
      f.close();
    }
  });
}
