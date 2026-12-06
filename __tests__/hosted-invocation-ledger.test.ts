import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openInvocationLedger } from '../src/hosted/ledger.js';

test('persists local execution once and scopes approval and ACK by gateway origin', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-hosted-ledger-'));
  const path = join(directory, 'hosted.sqlite');
  const gateway = 'https://gateway.example';
  const id = randomUUID();
  let exposures = 0;
  const execute = () => {
    exposures += 1;
    return 'local_probe_completed';
  };
  try {
    const first = openInvocationLedger(path, gateway);
    try {
      expect(first.approve(id, execute)).toBe(false);
      first.admit(id);
      expect(first.pendingAck()).toBeUndefined();
      expect(first.approve(id, execute)).toBe(true);
    } finally {
      first.close();
    }

    const second = openInvocationLedger(path, gateway);
    const other = openInvocationLedger(path, 'https://other.example');
    try {
      second.admit(id);
      expect(second.pendingAck()).toBe(id);
      expect(second.approve(id, execute)).toBe(false);
      expect(other.approve(id, execute)).toBe(false);
      expect(other.pendingAck()).toBeUndefined();
      second.acknowledge(id);
      expect(second.pendingAck()).toBeUndefined();
      expect(exposures).toBe(1);
      expect(second.status()).toEqual({
        executions: 1,
        invocation: { acknowledged: 1, id, result: 'local_probe_completed' },
      });
    } finally {
      other.close();
      second.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
