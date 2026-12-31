import { expect, test } from 'bun:test';
import { createHostGateway } from '../src/hosted/host-gateway.js';
import { setup } from './local-correspondence-fixture.js';

test('gateway transient HTTP failures remain retryable and definitive denials stay distinct', async () => {
  let status = 503;
  let payload: unknown = { result: { authorized: true } };
  const server = Bun.serve({
    fetch: () => Response.json(payload, { status }),
    hostname: '127.0.0.1',
    port: 0,
  });
  const gateway = createHostGateway({
    hostId: 'studio',
    origin: server.url.origin,
    token: 'synthetic-test-token',
  });
  gateway.bindLease({ isLive: () => true, token: crypto.randomUUID() });
  try {
    for (const transient of [408, 429, 500, 502, 503]) {
      status = transient;
      await expect(gateway.authorize('operation')).rejects.toThrow(
        'host_request_retryable'
      );
    }
    status = 409;
    await expect(gateway.authorize('operation')).rejects.toThrow(
      'host_request_rejected'
    );
    status = 401;
    await expect(gateway.authorize('operation')).rejects.toThrow(
      'host_unavailable'
    );
    await expect(
      gateway.claimSubmission('operation', 'test', true)
    ).rejects.toThrow('host_unavailable');
    for (const unusable of [404, 409]) {
      status = unusable;
      await expect(
        gateway.claimSubmission('operation', 'test', true)
      ).rejects.toThrow('host_request_retryable');
    }
    payload = { error: 'host_request_rejected' };
    status = 409;
    await expect(
      gateway.claimSubmission('operation', 'test', true)
    ).rejects.toThrow('host_request_rejected');
    status = 404;
    await expect(
      gateway.claimSubmission('operation', 'test', true)
    ).rejects.toThrow('host_request_retryable');
    status = 200;
    payload = { result: { authorized: true } };
    await expect(gateway.authorize('operation')).resolves.toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

test('a malformed claim response cannot settle a restored submission as rejected', async () => {
  const f = setup();
  const server = Bun.serve({
    fetch: () =>
      Response.json({
        result: { claimed: false, providerReceipt: null },
        unexpected: true,
      }),
    hostname: '127.0.0.1',
    port: 0,
  });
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
    const local = restore();
    expect(local.inspect(id)?.state).toBe('submitting');

    const gateway = createHostGateway({
      hostId: 'studio',
      origin: server.url.origin,
      token: 'synthetic-test-token',
    });
    gateway.bindLease({ isLive: () => true, token: crypto.randomUUID() });
    const claim = f.gateway.claimSubmission;
    f.gateway.claimSubmission = gateway.claimSubmission;
    await local.flush();
    expect(local.inspect(id)).toMatchObject({
      lastError: 'recovery_pending',
      providerState: null,
      state: 'submitting',
    });
    expect(f.inspect(id).providerReceipt).toBeNull();

    f.gateway.claimSubmission = claim;
    await local.flush();
    expect(f.inspect(id).providerReceipt?.state).toBe('unknown');
    const later = await local.admit(f.request('B'));
    expect(later.state).toBe('held');
    expect(f.controls.nativeCalls).toBe(1);
  } finally {
    await server.stop(true);
    f.close();
  }
});
