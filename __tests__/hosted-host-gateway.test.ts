import { expect, test } from 'bun:test';
import { createHostGateway } from '../src/hosted/host-gateway.js';

test('gateway transient HTTP failures remain retryable and definitive denials stay distinct', async () => {
  let status = 503;
  const server = Bun.serve({
    fetch: () => Response.json({ result: { authorized: true } }, { status }),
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
    status = 200;
    await expect(gateway.authorize('operation')).resolves.toBeUndefined();
  } finally {
    await server.stop(true);
  }
});
