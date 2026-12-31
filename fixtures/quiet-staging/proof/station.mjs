import assert from 'node:assert/strict';
import { startCorrespondenceHost } from '../../../src/hosted/host-client.js';
import { HOST_LEASE_HEADER } from '../../../src/hosted/host-wire.js';

// This station has no inbox or provider. Hold any synthetic delivery and
// exercise the actual lease, directory publication and replay protocol.
export const startProofStation = async (address, token, publish) => {
  assert.equal(address.hostname, '127.0.0.1');
  assert.equal(address.protocol, 'http:');
  const socketUrl = new URL('/hosts/fixture/connect', address);
  socketUrl.protocol = 'ws:';
  let lease;
  const headers = () => {
    assert.ok(lease?.isLive(), 'Expected a live local station');
    return { [HOST_LEASE_HEADER]: lease.token };
  };
  const client = startCorrespondenceHost({
    gateway: {
      bindLease: (value) => {
        lease = value;
      },
      socketUrl,
      token,
    },
    local: {
      admit: () =>
        Promise.resolve({
          localMessageId: null,
          reference: 'synthetic-hold',
          state: 'held',
        }),
      flush: () => Promise.resolve(),
    },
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
    return { checkOccupied, headers, stop: client.stop };
  } catch (error) {
    await client.stop();
    throw error;
  }
};
