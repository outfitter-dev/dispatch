import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NotFoundError, PermissionError } from '@ontrails/core';

import { openPrivateHookFile } from '../src/ingress/hook-file-io.js';
import { importHookFile } from '../src/ingress/hook-file.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const record = (sessionId: string): string =>
  JSON.stringify({
    captured_at: '2026-10-26T21:00:00.000Z',
    hook_event_name: 'Stop',
    schema_version: 1,
    session_id: sessionId,
    source: 'codex',
  });

const setup = () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-hook-recovery-'));
  directories.push(directory);
  const path = join(directory, 'capture.jsonl');
  writeFileSync(path, '', { mode: 0o600 });
  const identity = openIdentityStore(
    join(directory, 'dispatch.sqlite')
  ).unwrap();
  const station = identity.ensureStation({ name: 'Studio' }).unwrap();
  const observations = new ObservationStore(identity, {
    clock: () => '2026-10-26T22:00:00.000Z',
  });
  const input = {
    key: 'codex-hook-test',
    path,
    profileKey: 'default',
    provider: 'codex',
    stationId: station.id,
  } as const;
  return { directory, identity, input, observations, path };
};

const events = (identity: ReturnType<typeof setup>['identity']) =>
  identity
    .databaseConnection()
    .query<{ event_name: string }, []>(
      'SELECT event_name FROM observation_events ORDER BY sequence'
    )
    .all();

const rowCount = (
  identity: ReturnType<typeof setup>['identity'],
  table:
    | 'conversations'
    | 'observation_projections'
    | 'observation_source_receipts'
): number =>
  identity
    .databaseConnection()
    .query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`)
    .get()?.count ?? 0;

describe('hook file ingress recovery and file safety', () => {
  test('rejects a private FIFO without waiting for a writer or creating observation state', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-hook-fifo-'));
    directories.push(directory);
    const path = join(directory, 'capture.pipe');
    const created = Bun.spawnSync(['mkfifo', path], {
      stderr: 'pipe',
      stdout: 'pipe',
    });
    expect(created.exitCode).toBe(0);
    chmodSync(path, 0o600);

    const probe = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `
            import { ValidationError } from '@ontrails/core';
            import { importHookFile } from './src/ingress/hook-file.ts';
            import { openIdentityStore } from './src/store/identity/store.ts';
            import { ObservationStore } from './src/store/observations/store.ts';

            const fifoPath = process.env.DISPATCH_FIFO_PATH;
            const databasePath = process.env.DISPATCH_FIFO_DATABASE;
            if (fifoPath === undefined || databasePath === undefined) {
              throw new Error('missing FIFO probe path');
            }
            const identity = openIdentityStore(databasePath).unwrap();
            const station = identity.ensureStation({ name: 'Studio' }).unwrap();
            const observations = new ObservationStore(identity);
            const result = importHookFile(observations, {
              key: 'fifo-probe',
              path: fifoPath,
              profileKey: 'default',
              provider: 'codex',
              stationId: station.id,
            });
            const database = identity.databaseConnection();
            const count = (table) =>
              database.query('SELECT count(*) AS count FROM ' + table).get().count;
            console.log(JSON.stringify({
              message: result.isErr() ? result.error.message : null,
              rows: {
                conversations: count('conversations'),
                events: count('observation_events'),
                projections: count('observation_projections'),
                sources: count('observation_sources'),
              },
              validationError:
                result.isErr() && result.error instanceof ValidationError,
            }));
            identity.close();
          `,
      ],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          ...process.env,
          DISPATCH_FIFO_DATABASE: join(directory, 'dispatch.sqlite'),
          DISPATCH_FIFO_PATH: path,
        },
        killSignal: 'SIGKILL',
        stderr: 'pipe',
        stdout: 'pipe',
        timeout: 1500,
      }
    );

    expect(probe.exitCode).toBe(0);
    expect(probe.stderr.toString()).toBe('');
    expect(JSON.parse(probe.stdout.toString())).toEqual({
      message: 'Hook capture path must be a regular file',
      rows: {
        conversations: 0,
        events: 0,
        projections: 0,
        sources: 0,
      },
      validationError: true,
    });
  }, 5000);

  test('holds an unterminated fragment until its newline arrives', () => {
    const state = setup();
    const complete = record('partial');
    writeFileSync(state.path, complete, { mode: 0o600 });

    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      cursorOffset: 0,
      observations: 0,
      trailingBytes: Buffer.byteLength(complete),
    });
    writeFileSync(state.path, `${complete}\n`, { mode: 0o600 });
    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({ observations: 1, trailingBytes: 0 });
    state.identity.close();
  });

  test('rolls event, identity, projection, receipt, and cursor back together', () => {
    const state = setup();
    writeFileSync(state.path, `${record('atomic')}\n`, { mode: 0o600 });
    const database = state.identity.databaseConnection();
    database.run(`CREATE TRIGGER reject_test_receipt
      BEFORE INSERT ON observation_source_receipts
      BEGIN SELECT RAISE(ABORT, 'reject test receipt'); END`);

    expect(importHookFile(state.observations, state.input).isErr()).toBe(true);
    expect(events(state.identity)).toEqual([]);
    expect(rowCount(state.identity, 'conversations')).toBe(0);
    expect(rowCount(state.identity, 'observation_projections')).toBe(0);
    expect(rowCount(state.identity, 'observation_source_receipts')).toBe(0);
    expect(
      database
        .query<{ cursor: number }, []>(
          'SELECT cursor_offset AS cursor FROM observation_source_generations'
        )
        .get()?.cursor
    ).toBe(0);

    database.run('DROP TRIGGER reject_test_receipt');
    expect(
      importHookFile(state.observations, state.input).unwrap().observations
    ).toBe(1);
    state.identity.close();
  });

  test('resumes the committed cursor after closing and reopening the database', () => {
    const state = setup();
    writeFileSync(state.path, `${record('restart')}\n`, { mode: 0o600 });
    expect(
      importHookFile(state.observations, state.input).unwrap().observations
    ).toBe(1);
    state.identity.close();

    const reopenedIdentity = openIdentityStore(
      join(state.directory, 'dispatch.sqlite')
    ).unwrap();
    const reopenedObservations = new ObservationStore(reopenedIdentity);
    expect(
      importHookFile(reopenedObservations, state.input).unwrap()
    ).toMatchObject({ observations: 0, trailingBytes: 0 });
    expect(events(reopenedIdentity)).toHaveLength(1);
    reopenedIdentity.close();
  });

  test('turns a rotated unterminated fragment into one transition gap', () => {
    const state = setup();
    writeFileSync(state.path, record('lost-fragment'), { mode: 0o600 });
    expect(
      importHookFile(state.observations, state.input).unwrap().cursorOffset
    ).toBe(0);

    const replacement = join(state.directory, 'rotated.jsonl');
    writeFileSync(replacement, `${record('replacement')}\n`, { mode: 0o600 });
    renameSync(replacement, state.path);
    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      generation: 2,
      observations: 1,
      resetReason: 'source_replaced',
    });
    expect(events(state.identity).map(({ event_name }) => event_name)).toEqual([
      'source_replaced',
      'Stop',
    ]);
    state.identity.close();
  });

  test('refuses public capture files', () => {
    const state = setup();
    writeFileSync(state.path, `${record('one')}\n`, { mode: 0o644 });
    chmodSync(state.path, 0o644);

    expect(importHookFile(state.observations, state.input).isErr()).toBe(true);
    state.identity.close();
  });

  test('does not let a source key retarget its registered scope', () => {
    const state = setup();
    writeFileSync(state.path, `${record('scoped')}\n`, { mode: 0o600 });
    importHookFile(state.observations, state.input).unwrap();

    expect(
      importHookFile(state.observations, {
        ...state.input,
        profileKey: 'different-profile',
      }).isErr()
    ).toBe(true);
    expect(events(state.identity)).toHaveLength(1);
    state.identity.close();
  });

  test('returns read failures as Results', () => {
    const state = setup();
    rmSync(state.path);
    const missing = openPrivateHookFile(state.path);
    expect(missing.isErr()).toBe(true);
    if (missing.isErr()) {
      expect(missing.error).toBeInstanceOf(NotFoundError);
      expect(missing.error.message).toBe('Hook capture file not found');
      expect(missing.error.message).not.toContain(state.path);
    }
    const imported = importHookFile(state.observations, state.input);
    expect(imported.isErr()).toBe(true);
    if (imported.isErr()) {
      expect(imported.error).toBeInstanceOf(NotFoundError);
    }
    state.identity.close();
  });

  test('refuses a symlinked capture path without reading its target', () => {
    const state = setup();
    const target = join(state.directory, 'target.jsonl');
    writeFileSync(target, `${record('target')}\n`, { mode: 0o600 });
    rmSync(state.path);
    symlinkSync(target, state.path);

    const imported = importHookFile(state.observations, state.input);
    expect(imported.isErr()).toBe(true);
    if (imported.isErr()) {
      expect(imported.error).toBeInstanceOf(PermissionError);
    }
    expect(events(state.identity)).toEqual([]);
    state.identity.close();
  });

  test('advances through an oversized unterminated record across restart', () => {
    const state = setup();
    const embeddedJson = record('must-not-be-parsed');
    const validAfterNewline = record('after-oversized');
    const content = `{"source":"codex","prompt":"${'x'.repeat(
      8 * 1024 * 1024 + 128
    )}${embeddedJson}\n${validAfterNewline}\n`;
    writeFileSync(state.path, content, { mode: 0o600 });

    const first = importHookFile(state.observations, state.input).unwrap();
    expect(first).toMatchObject({
      bytesRead: 8 * 1024 * 1024,
      cursorOffset: 8 * 1024 * 1024,
      gaps: 1,
      observations: 0,
      trailingBytes: 0,
    });
    state.identity.close();

    const reopenedIdentity = openIdentityStore(
      join(state.directory, 'dispatch.sqlite')
    ).unwrap();
    const reopenedObservations = new ObservationStore(reopenedIdentity);
    const second = importHookFile(reopenedObservations, state.input).unwrap();
    expect(second.cursorOffset).toBe(Buffer.byteLength(content));
    expect(second.cursorOffset).toBeGreaterThan(first.cursorOffset);
    expect(second).toMatchObject({
      gaps: 0,
      observations: 1,
      trailingBytes: 0,
    });
    expect(
      events(reopenedIdentity).map(({ event_name }) => event_name)
    ).toEqual(['malformed_record', 'Stop']);
    expect(
      importHookFile(reopenedObservations, state.input).unwrap()
    ).toMatchObject({ gaps: 0, observations: 0, trailingBytes: 0 });
    reopenedIdentity.close();
  });
});
