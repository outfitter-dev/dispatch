import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importHookFile } from '../src/ingress/hook-file.js';
import type { HookFileInput } from '../src/ingress/hook-file.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('hook file provider classification', () => {
  test('scopes a complete oversized record to its recognized provider', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-hook-provider-'));
    directories.push(directory);
    const path = join(directory, 'capture.jsonl');
    const identity = openIdentityStore(
      join(directory, 'dispatch.sqlite')
    ).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const observations = new ObservationStore(identity);
    const codexInput: HookFileInput = {
      key: 'codex-oversized-test',
      path,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    };
    const claudeInput: HookFileInput = {
      ...codexInput,
      key: 'claude-oversized-test',
      provider: 'claude',
    };
    const oversizedClaude = JSON.stringify({
      captured_at: '2026-10-26T21:00:00.000Z',
      hook_event_name: 'Stop',
      prompt: 'x'.repeat(300 * 1024),
      schema_version: 1,
      session_id: 'claude-oversized',
      source: 'claude',
    });
    writeFileSync(path, `${oversizedClaude}\n`, { mode: 0o600 });

    expect(importHookFile(observations, codexInput).unwrap()).toMatchObject({
      gaps: 0,
      observations: 0,
      skipped: 1,
    });
    expect(
      identity
        .databaseConnection()
        .query<{ count: number }, []>(
          'SELECT count(*) AS count FROM observation_events'
        )
        .get()?.count
    ).toBe(0);
    expect(importHookFile(observations, claudeInput).unwrap()).toMatchObject({
      gaps: 1,
      observations: 0,
      skipped: 0,
    });
    expect(
      identity
        .databaseConnection()
        .query<{ event_name: string }, []>(
          'SELECT event_name FROM observation_events'
        )
        .all()
    ).toEqual([{ event_name: 'malformed_record' }]);
    identity.close();
  });

  test('gaps invalid canonical timestamps and continues to a valid record', () => {
    for (const invalidTimestamp of [
      '2026-10-26T22:00:00.1234Z',
      '2026-02-30T22:00:00.000Z',
    ]) {
      const directory = mkdtempSync(join(tmpdir(), 'dispatch-hook-time-'));
      directories.push(directory);
      const path = join(directory, 'capture.jsonl');
      const databasePath = join(directory, 'dispatch.sqlite');
      const identity = openIdentityStore(databasePath).unwrap();
      const station = identity.ensureStation({ name: 'Studio' }).unwrap();
      const observations = new ObservationStore(identity);
      const input: HookFileInput = {
        key: 'codex-time-test',
        path,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      };
      const invalid = JSON.stringify({
        captured_at: invalidTimestamp,
        hook_event_name: 'Stop',
        schema_version: 1,
        session_id: 'invalid-time',
        source: 'codex',
      });
      const valid = JSON.stringify({
        captured_at: '2026-10-26T22:00:00.000Z',
        hook_event_name: 'Stop',
        schema_version: 1,
        session_id: 'valid-time',
        source: 'codex',
      });
      const content = `${invalid}\n${valid}\n`;
      writeFileSync(path, content, { mode: 0o600 });

      expect(importHookFile(observations, input).unwrap()).toMatchObject({
        cursorOffset: Buffer.byteLength(content),
        gaps: 1,
        observations: 1,
      });
      expect(
        identity
          .databaseConnection()
          .query<{ event_name: string }, []>(
            'SELECT event_name FROM observation_events ORDER BY sequence'
          )
          .all()
      ).toEqual([{ event_name: 'malformed_record' }, { event_name: 'Stop' }]);
      identity.close();

      const reopenedIdentity = openIdentityStore(databasePath).unwrap();
      const reopenedObservations = new ObservationStore(reopenedIdentity);
      expect(
        importHookFile(reopenedObservations, input).unwrap()
      ).toMatchObject({
        cursorOffset: Buffer.byteLength(content),
        gaps: 0,
        observations: 0,
      });
      reopenedIdentity.close();
    }
  });
});
