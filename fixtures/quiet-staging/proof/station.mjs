import assert from 'node:assert/strict';
import { proofEcho } from './echo.mjs';
import { createHostGateway } from '../../../src/hosted/host-gateway.js';
import { startCorrespondenceHost } from '../../../src/hosted/host-client.js';
import { HOST_LEASE_HEADER } from '../../../src/hosted/host-wire.js';

// The fixture is local only. Non-measurement deliveries stay held.
export const startProofStation = async (address, token, publish, request) => {
  assert.equal(address.hostname, '127.0.0.1');
  assert.equal(address.protocol, 'http:');
  // Keep the issuer's outbound fetch prohibition intact. Reuse the same
  // loopback Worker transport as the SDK, restricted to its exact origin.
  const gateway = createHostGateway(
    { hostId: 'fixture', origin: address.origin, token },
    (url, init) => {
      assert.equal(url.origin, address.origin);
      return request(url.pathname, init);
    }
  );
  const { socketUrl } = gateway;
  const echo = proofEcho(gateway);
  let lease;
  const headers = () => {
    assert.ok(lease?.isLive(), 'Expected a live local station');
    return { [HOST_LEASE_HEADER]: lease.token };
  };
  const client = startCorrespondenceHost({
    gateway: {
      bindLease: (value) => {
        lease = value;
        gateway.bindLease(value);
      },
      socketUrl,
      token,
    },
    local: echo.local,
    publish: () => publish(headers()),
  });
  try {
    await client.initial;
    assert.equal(client.status().state, 'connected');
    const checkOccupied = async () => {
      const duplicate = new WebSocket(socketUrl, {
        headers: { authorization: `Bearer ${token}` },
      });
      const closed = Promise.withResolvers();
      duplicate.addEventListener('close', (event) =>
        closed.resolve(event.code)
      );
      const timer = setTimeout(
        () => closed.reject(new Error('duplicate handshake timed out')),
        3000
      );
      try {
        const code = await closed.promise;
        assert.equal(code, 1011);
        assert.equal(client.status().state, 'connected');
      } finally {
        clearTimeout(timer);
        duplicate.close();
      }
    };
    return { checkOccupied, headers, measure: echo.measure, stop: client.stop };
  } catch (error) {
    await client.stop();
    throw error;
  }
};
