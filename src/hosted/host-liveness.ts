import { HOST_HANDSHAKE_MS, HOST_LEASE_MS } from './host-wire.js';

/** Equal jitter prevents a recovering gateway from receiving all peers at once. */
export const reconnectDelay = (failures: number, sample = Math.random()) => {
  const ceiling = Math.min(30_000, 500 * 2 ** Math.min(6, failures));
  return Math.floor((ceiling / 2) * (1 + sample));
};

export const hostDeadline = (state: 'connecting' | 'connected', at: number) =>
  at + (state === 'connecting' ? HOST_HANDSHAKE_MS : HOST_LEASE_MS);
