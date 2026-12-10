import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startHostedStream } from '../src/hosted/stream-client.js';
import { openInvocationLedger } from '../src/hosted/ledger.js';

test('stream reservations commit in order and replay the same receipt after restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-stream-'));
  const path = join(directory, 'ledger.sqlite');
  const scope = 'https://relay.example/hosts/probe';
  const first = { id: randomUUID(), payload: 'first', sequence: 1 };
  const second = { id: randomUUID(), payload: 'second', sequence: 2 };
  try {
    const ledger = openInvocationLedger(path, scope);
    const { incarnation } = ledger.streamIdentity();
    expect(() => ledger.receiveStream(second)).toThrow('gap');
    const receipt = ledger.receiveStream(first);
    expect(receipt.result).toBe('first');
    ledger.close();
    const resumed = openInvocationLedger(path, scope);
    try {
      expect(resumed.streamIdentity()).toEqual({ cursor: 1, incarnation });
      expect(resumed.receiveStream(first)).toEqual(receipt);
      expect(() =>
        resumed.receiveStream({ ...first, payload: 'changed' })
      ).toThrow('conflict');
      expect(() => resumed.receiveStream({ ...second, id: first.id })).toThrow(
        'conflict'
      );
      expect(resumed.receiveStream(second).sequence).toBe(2);
      expect(resumed.streamIdentity().cursor).toBe(2);
    } finally {
      resumed.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('policy fencing holds the actual client instead of reclaiming the socket', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-stream-fence-'));
  let connections = 0;
  const relay = Bun.serve({
    fetch(request, server) {
      if (server.upgrade(request)) {
        return;
      }
      return new Response(null, { status: 400 });
    },
    hostname: '127.0.0.1',
    port: 0,
    websocket: {
      message() {},
      open(socket) {
        connections += 1;
        socket.close(1008, 'Superseded');
      },
    },
  });
  const client = startHostedStream({
    host: 'probe',
    ledgerPath: join(directory, 'ledger.sqlite'),
    origin: relay.url.origin,
    token: 'test-host-token',
  });
  try {
    const deadline = Date.now() + 2000;
    while (client.status().state !== 'held' && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(client.status().state).toBe('held');
    await Bun.sleep(350);
    expect(connections).toBe(1);
  } finally {
    client.stop();
    await relay.stop(true);
    rmSync(directory, { force: true, recursive: true });
  }
});
