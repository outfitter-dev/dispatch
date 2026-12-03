import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importHookFile } from '../src/ingress/hook-file.js';
import type { HookFileInput } from '../src/ingress/hook-file.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const directories: string[] = [];

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-hook-ingress-'));
  directories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const record = (
  sessionId: string,
  eventName = 'Stop',
  source: 'claude' | 'codex' = 'codex'
): string =>
  JSON.stringify({
    captured_at: '2026-10-26T21:00:00.000Z',
    hook_event_name: eventName,
    schema_version: 1,
    session_id: sessionId,
    source,
  });

const setup = (provider: 'claude' | 'codex' = 'codex') => {
  const directory = temporaryDirectory();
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
    key: `${provider}-hook-test`,
    path,
    profileKey: 'default',
    provider,
    stationId: station.id,
  } as const;
  return { directory, identity, input, observations, path };
};

const events = (identity: ReturnType<typeof setup>['identity']) =>
  identity
    .databaseConnection()
    .query<{ byte_start: number; event_name: string; kind: string }, []>(
      'SELECT byte_start, event_name, kind FROM observation_events ORDER BY sequence'
    )
    .all();

describe('hook file ingress', () => {
  test('imports valid/bad/valid framed records, skips blanks, and resumes exactly', () => {
    const state = setup();
    const content = `\n${record('one')}\n{bad json\n\n${record('two')}\n`;
    writeFileSync(state.path, content, { mode: 0o600 });

    const first = importHookFile(state.observations, state.input).unwrap();
    expect(first).toMatchObject({ gaps: 1, observations: 2 });
    expect(first.cursorOffset).toBe(Buffer.byteLength(content));
    expect(
      events(state.identity).map(({ event_name, kind }) => [kind, event_name])
    ).toEqual([
      ['native', 'Stop'],
      ['gap', 'malformed_record'],
      ['native', 'Stop'],
    ]);

    const replay = importHookFile(state.observations, state.input).unwrap();
    expect(replay).toMatchObject({ gaps: 0, observations: 0 });
    expect(events(state.identity)).toHaveLength(3);
    state.identity.close();
  });

  test('imports a shared Claude and Codex daily file through provider-scoped passes', () => {
    const state = setup('codex');
    const claudeInput: HookFileInput = {
      ...state.input,
      key: 'claude-hook-test',
      provider: 'claude',
    };
    const content = `\n${record('codex-one', 'SessionStart')}\n${record(
      'claude-one',
      'SessionStart',
      'claude'
    )}\n${record('codex-one')}\n${record('claude-one', 'Stop', 'claude')}\n`;
    writeFileSync(state.path, content, { mode: 0o600 });

    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      gaps: 0,
      observations: 2,
      skipped: 2,
    });
    expect(
      importHookFile(state.observations, claudeInput).unwrap()
    ).toMatchObject({
      gaps: 0,
      observations: 2,
      skipped: 2,
    });

    const database = state.identity.databaseConnection();
    expect(
      database
        .query<
          {
            cursor_offset: number;
            profile_key: string;
            provider: string;
            source_key: string;
          },
          []
        >(`SELECT s.source_key, s.provider, s.profile_key, g.cursor_offset
           FROM observation_sources s
           JOIN observation_source_generations g ON g.source_id = s.id
           WHERE g.is_current = 1
           ORDER BY s.provider`)
        .all()
    ).toEqual([
      {
        cursor_offset: Buffer.byteLength(content),
        profile_key: 'default',
        provider: 'claude',
        source_key: 'claude-hook-test',
      },
      {
        cursor_offset: Buffer.byteLength(content),
        profile_key: 'default',
        provider: 'codex',
        source_key: 'codex-hook-test',
      },
    ]);
    expect(
      database
        .query<{ provider: string }, []>(
          'SELECT provider FROM conversations ORDER BY provider'
        )
        .all()
    ).toEqual([{ provider: 'claude' }, { provider: 'codex' }]);
    expect(
      database
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM observation_events WHERE kind = 'gap'"
        )
        .get()?.count
    ).toBe(0);
    expect(events(state.identity)).toHaveLength(4);
    state.identity.close();
  });

  test('keeps identical Stops, skips another provider, and gaps an unknown provider', () => {
    const state = setup('codex');
    const stop = record('same');
    const otherProvider = record('claude-session', 'Stop', 'claude');
    const malformedOtherProvider = JSON.stringify({
      ...JSON.parse(record('claude-private', 'Stop', 'claude')),
      prompt: 'private',
    });
    const unknownProvider = JSON.stringify({
      ...JSON.parse(record('unknown')),
      source: 'other',
    });
    writeFileSync(
      state.path,
      `${stop}\n${stop}\n${otherProvider}\n${malformedOtherProvider}\n${unknownProvider}\n`,
      {
        mode: 0o600,
      }
    );

    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      gaps: 1,
      observations: 2,
      skipped: 2,
    });
    expect(events(state.identity).map((event) => event.byte_start)).toEqual([
      0,
      Buffer.byteLength(`${stop}\n`),
      Buffer.byteLength(
        `${stop}\n${stop}\n${otherProvider}\n${malformedOtherProvider}\n`
      ),
    ]);
    state.identity.close();
  });

  test('starts fenced generations for replacement, truncation, and checkpoint mutation', () => {
    const state = setup();
    const first = `${record('one')}\n`;
    writeFileSync(state.path, first, { mode: 0o600 });
    expect(
      importHookFile(state.observations, state.input).unwrap().generation
    ).toBe(1);

    const replacement = join(state.directory, 'replacement.jsonl');
    writeFileSync(replacement, `${record('two')}\n`, { mode: 0o600 });
    renameSync(replacement, state.path);
    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      generation: 2,
      resetReason: 'source_replaced',
    });

    truncateSync(state.path, 0);
    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      generation: 3,
      resetReason: 'source_truncated',
    });

    writeFileSync(state.path, `${record('three')}\n`, { mode: 0o600 });
    importHookFile(state.observations, state.input).unwrap();
    const mutated = `${record('THREE')}\n`;
    expect(Buffer.byteLength(mutated)).toBe(
      Buffer.byteLength(`${record('three')}\n`)
    );
    writeFileSync(state.path, mutated, { mode: 0o600 });
    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      generation: 4,
      resetReason: 'source_mutated',
    });
    state.identity.close();
  });

  test('turns oversized and body-bearing records into one bounded gap each', () => {
    const state = setup();
    const oversized = `{"x":"${'x'.repeat(300 * 1024)}"}`;
    const body = JSON.stringify({
      ...JSON.parse(record('body')),
      prompt: 'private',
    });
    const unsupported = record('future', 'FutureEvent');
    writeFileSync(state.path, `${oversized}\n${body}\n${unsupported}\n`, {
      mode: 0o600,
    });

    expect(
      importHookFile(state.observations, state.input).unwrap()
    ).toMatchObject({
      bytesRead: Buffer.byteLength(`${oversized}\n${body}\n${unsupported}\n`),
      gaps: 3,
      observations: 0,
    });
    expect(events(state.identity).map((event) => event.event_name)).toEqual([
      'malformed_record',
      'malformed_record',
      'malformed_record',
    ]);
    state.identity.close();
  });
});
