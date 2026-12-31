import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError, Result, ValidationError } from '@ontrails/core';

import { readAgentTurn } from '../src/runtime/agent-turn.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
  NativeKey,
} from '../src/store/identity/types.js';
import { ObservationStore } from '../src/store/observations/store.js';
import type {
  NativeObservationEnvelope,
  SourceRecordPosition,
} from '../src/store/observations/types.js';

const directories: string[] = [];

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-observation-'));
  directories.push(directory);
  return join(directory, 'dispatch.sqlite');
};

const identifiers = (): Record<IdentityIdKind, string[]> => ({
  ho: ['ho_00000000000000000000000001'],
  rs: [
    'rs_00000000000000000000000001',
    'rs_00000000000000000000000002',
    'rs_00000000000000000000000003',
  ],
});

const identityDependencies = (
  ids: Record<IdentityIdKind, string[]>,
  clock: () => string
): IdentityStoreDependencies => ({
  clock,
  idGenerator: (kind) => {
    const id = ids[kind].shift();
    if (id === undefined) {
      throw new Error(`No ${kind} identity remains`);
    }
    return id;
  },
});

const nativeKey = (hostId: string): NativeKey => ({
  hostId,
  nativeConversationId: 'native-session',
  profileKey: 'default',
  provider: 'codex',
});

const envelope = (
  hookEventName: string,
  capturedAt: string,
  extra: Readonly<Record<string, unknown>> = {}
): NativeObservationEnvelope => ({
  captured_at: capturedAt,
  hook_event_name: hookEventName,
  schema_version: 1,
  session_id: 'native-session',
  source: 'codex',
  ...extra,
});

const sourcePosition = (
  sourceId: number,
  byteStart: number,
  byteEnd: number,
  recordHash: string,
  generation = 1
): SourceRecordPosition => ({
  byteEnd,
  byteStart,
  checkpointHash: `checkpoint-${byteEnd}`,
  generation,
  length: byteEnd,
  recordHash,
  sourceId,
});

const setup = () => {
  let now = '2026-10-26T22:00:00.000Z';
  const clock = () => now;
  const path = temporaryDatabase();
  const identity = openIdentityStore(
    path,
    identityDependencies(identifiers(), clock)
  ).unwrap();
  const host = identity.ensureHost({ name: 'Studio' }).unwrap();
  const observations = new ObservationStore(identity, {
    clock,
    staleAfterMs: 60_000,
  });
  return {
    host,
    identity,
    observations,
    path,
    setNow: (value: string) => {
      now = value;
    },
  };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('observation journal and projection', () => {
  test('auto-registers scoped native sessions without a Rex binding and keeps Stop as a boundary', () => {
    const { identity, observations, host } = setup();

    observations
      .recordNativeObservation({
        envelope: envelope('SessionStart', '2026-10-26T22:00:00.000Z', {
          content: 'must not be retained',
          cwd: '/worktree',
        }),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    const stop = observations
      .recordNativeObservation({
        envelope: envelope('Stop', '2026-10-26T22:00:10.000Z', {
          response_body: 'private response',
          turn_id: 'turn-1',
        }),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();

    expect(stop.metadata).toEqual({
      hook_event_name: 'Stop',
      schema_version: 1,
      session_id: 'native-session',
      source: 'codex',
      turn_id: 'turn-1',
    });
    const [conversation] = identity.listConversations().unwrap();
    expect(conversation).toBeDefined();
    if (conversation === undefined) {
      return;
    }
    expect(identity.currentBinding(conversation.id).unwrap()).toBeNull();
    const projection = observations.getProjection(conversation.id).unwrap();
    expect(projection.activity).toMatchObject({
      lastKnownState: 'boundary',
      state: 'boundary',
    });
    expect(projection.presence.state).toBe('present');
    expect(projection.task.state).toBe('unknown');
    identity.close();
  });

  test('deduplicates an exact source replay but preserves identical Stops at different offsets', () => {
    const { identity, observations, host } = setup();
    const source = observations
      .ensureSource({
        hostId: host.id,
        key: 'codex-daily',
        path: '/capture/2026-10-26.jsonl',
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap();
    observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 0,
        headFingerprint: '4096:head',
        inode: 'ino-1',
        length: 0,
        reason: 'initial',
        sourceId: source.id,
      })
      .unwrap();
    const firstPosition = sourcePosition(source.id, 0, 100, 'same-stop-hash');
    const first = observations
      .ingestSourceRecord(firstPosition, (transaction) =>
        transaction.recordNativeObservation({
          envelope: envelope('Stop', '2026-10-26T22:00:10.000Z', {
            turn_id: 'turn-1',
          }),
        })
      )
      .unwrap();
    expect(first.replayed).toBe(false);

    let replayCallbackRan = false;
    const replay = observations
      .ingestSourceRecord(firstPosition, () => {
        replayCallbackRan = true;
        return Result.err(new ValidationError('must not run'));
      })
      .unwrap();
    expect(replay.replayed).toBe(true);
    expect(replayCallbackRan).toBe(false);
    expect(replay.value).toEqual(first.value);

    observations
      .ingestSourceRecord(
        sourcePosition(source.id, 100, 200, 'same-stop-hash'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('Stop', '2026-10-26T22:00:10.000Z', {
              turn_id: 'turn-1',
            }),
          })
      )
      .unwrap();
    const [conversation] = identity.listConversations().unwrap();
    expect(conversation).toBeDefined();
    if (conversation === undefined) {
      return;
    }
    expect(
      observations
        .listTimeline({ conversationId: conversation.id })
        .unwrap()
        .events.map((event) => event.eventName)
    ).toEqual(['Stop', 'Stop']);
    identity.close();
  });

  test('journals late observations without regressing a newer dimension', () => {
    const { identity, observations, host } = setup();
    const working = observations
      .recordNativeObservation({
        envelope: envelope('UserPromptSubmit', '2026-10-26T22:00:20.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    observations
      .recordNativeObservation({
        envelope: envelope('Stop', '2026-10-26T22:00:10.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    const [conversation] = identity.listConversations().unwrap();
    expect(conversation).toBeDefined();
    if (conversation === undefined) {
      return;
    }
    expect(
      observations.getProjection(conversation.id).unwrap().activity
    ).toMatchObject({
      capturedAt: working.capturedAt,
      lastKnownState: 'working',
      state: 'working',
    });
    expect(
      observations.listTimeline({ conversationId: conversation.id }).unwrap()
        .events
    ).toHaveLength(2);
    identity.close();
  });

  test('canonicalizes timestamps before ordering late and equal-instant evidence', () => {
    const { identity, observations, setNow, host } = setup();
    setNow('2026-10-26T22:00:20Z');
    const key = nativeKey(host.id);
    const working = observations
      .recordNativeObservation({
        envelope: envelope('PreToolUse', '2026-10-26T22:00:10.50Z'),
        nativeKey: key,
      })
      .unwrap();
    const lateStop = observations
      .recordNativeObservation({
        envelope: envelope('Stop', '2026-10-26T22:00:10Z'),
        nativeKey: key,
      })
      .unwrap();
    expect(working.capturedAt).toBe('2026-10-26T22:00:10.500Z');
    expect(working.recordedAt).toBe('2026-10-26T22:00:20.000Z');
    expect(lateStop.capturedAt).toBe('2026-10-26T22:00:10.000Z');
    expect(working.conversationId).not.toBeNull();
    if (working.conversationId === null) {
      return;
    }
    expect(
      observations.getProjection(working.conversationId).unwrap().activity
    ).toMatchObject({
      capturedAt: working.capturedAt,
      sequence: working.sequence,
      state: 'working',
    });

    const tiedStop = observations
      .recordNativeObservation({
        envelope: envelope('Stop', '2026-10-26T22:00:10.500Z'),
        nativeKey: key,
      })
      .unwrap();
    expect(
      observations.getProjection(working.conversationId).unwrap().activity
    ).toMatchObject({
      capturedAt: tiedStop.capturedAt,
      sequence: tiedStop.sequence,
      state: 'boundary',
    });

    const invalidDate = observations.recordNativeObservation({
      envelope: envelope('Stop', '2026-02-30T22:00:11Z'),
      nativeKey: key,
    });
    expect(invalidDate.isErr()).toBe(true);
    if (invalidDate.isErr()) {
      expect(invalidDate.error).toBeInstanceOf(ValidationError);
    }
    expect(
      observations
        .listTimeline({ conversationId: working.conversationId })
        .unwrap().events
    ).toHaveLength(3);

    const gap = observations
      .recordGap({
        capturedAt: '2026-10-26T22:00:12Z',
        conversationId: working.conversationId,
        reason: 'source_gap',
      })
      .unwrap();
    expect(gap).toMatchObject({
      capturedAt: '2026-10-26T22:00:12.000Z',
      recordedAt: '2026-10-26T22:00:20.000Z',
    });
    identity.close();
  });

  test('rejects unsupported sub-millisecond and clock precision atomically', () => {
    const { identity, observations, setNow, host } = setup();
    const source = observations
      .ensureSource({
        hostId: host.id,
        key: 'codex-precision',
        path: '/capture/precision.jsonl',
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap();
    observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 0,
        headFingerprint: '4096:head',
        inode: 'ino-1',
        length: 0,
        reason: 'initial',
        sourceId: source.id,
      })
      .unwrap();
    const position = sourcePosition(source.id, 0, 100, 'precision-record');

    for (const capturedAt of [
      '2026-10-26T22:00:10.5009Z',
      '2026-10-26T22:00:10.5001Z',
    ]) {
      const rejected = observations.ingestSourceRecord(
        position,
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('PreToolUse', capturedAt),
          })
      );
      expect(rejected.isErr()).toBe(true);
      if (rejected.isErr()) {
        expect(rejected.error).toBeInstanceOf(ValidationError);
      }
    }
    const rejectedGap = observations.ingestSourceRecord(
      position,
      (transaction) =>
        transaction.recordGap({
          capturedAt: '2026-10-26T22:00:10.5009Z',
          reason: 'malformed_record',
        })
    );
    expect(rejectedGap.isErr()).toBe(true);

    setNow('2026-10-26T22:00:20.0001Z');
    const rejectedClock = observations.ingestSourceRecord(
      position,
      (transaction) =>
        transaction.recordNativeObservation({
          envelope: envelope('PreToolUse', '2026-10-26T22:00:10.500Z'),
        })
    );
    expect(rejectedClock.isErr()).toBe(true);

    expect(
      observations.getSourceState(source.id).unwrap().generation
    ).toMatchObject({ cursorOffset: 0 });
    expect(identity.listConversations().unwrap()).toEqual([]);
    expect(observations.listProjections().unwrap()).toEqual([]);
    expect(
      identity
        .databaseConnection()
        .query<{ count: number }, []>(
          'SELECT count(*) AS count FROM observation_events'
        )
        .get()?.count
    ).toBe(0);
    identity.close();
  });

  test('keeps activity, presence, attention, and task as separate dimensions', () => {
    const { identity, observations, host } = setup();
    const claudeKey: NativeKey = {
      ...nativeKey(host.id),
      nativeConversationId: 'claude-session',
      provider: 'claude',
    };
    const notification = observations
      .recordNativeObservation({
        envelope: envelope('Notification', '2026-10-26T22:00:01.000Z', {
          notification_type: 'permission_prompt',
          session_id: 'claude-session',
          source: 'claude',
        }),
        nativeKey: claudeKey,
      })
      .unwrap();
    expect(notification.conversationId).not.toBeNull();
    if (notification.conversationId === null) {
      return;
    }
    const claudeProjection = observations
      .getProjection(notification.conversationId)
      .unwrap();
    expect(claudeProjection.activity.state).toBe('unknown');
    expect(claudeProjection.attention).toMatchObject({
      notificationType: 'permission_prompt',
      state: 'observed',
    });
    expect(claudeProjection.presence.state).toBe('unknown');
    expect(claudeProjection.task.state).toBe('unknown');

    const interrupted = observations
      .recordNativeObservation({
        envelope: envelope('Interrupt', '2026-10-26T22:00:02.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    expect(interrupted.conversationId).not.toBeNull();
    if (interrupted.conversationId === null) {
      return;
    }
    const codexProjection = observations
      .getProjection(interrupted.conversationId)
      .unwrap();
    expect(codexProjection.activity.state).toBe('interrupted');
    expect(codexProjection.attention.state).toBe('unknown');
    expect(codexProjection.presence.state).toBe('unknown');
    expect(codexProjection.task.state).toBe('unknown');
    identity.close();
  });

  test('does not refresh stale native dimensions from an unrelated notification', () => {
    const { identity, observations, host } = setup();
    const key: NativeKey = {
      ...nativeKey(host.id),
      provider: 'claude',
    };
    const claudeEnvelope = (
      eventName: string,
      capturedAt: string,
      extra: Readonly<Record<string, unknown>> = {}
    ): NativeObservationEnvelope =>
      envelope(eventName, capturedAt, { source: 'claude', ...extra });
    observations
      .recordNativeObservation({
        envelope: claudeEnvelope('SessionStart', '2026-10-26T21:50:00.000Z'),
        nativeKey: key,
      })
      .unwrap();
    observations
      .recordNativeObservation({
        envelope: claudeEnvelope('PreToolUse', '2026-10-26T21:50:01.000Z'),
        nativeKey: key,
      })
      .unwrap();
    const notification = observations
      .recordNativeObservation({
        envelope: claudeEnvelope('Notification', '2026-10-26T21:59:50.000Z', {
          notification_type: 'permission_prompt',
        }),
        nativeKey: key,
      })
      .unwrap();
    expect(notification.conversationId).not.toBeNull();
    if (notification.conversationId === null) {
      return;
    }

    const projection = observations
      .getProjection(notification.conversationId)
      .unwrap();
    expect(projection.freshness).toMatchObject({ ageMs: 10_000, stale: false });
    expect(projection.activity).toMatchObject({
      lastKnownState: 'working',
      state: 'unknown',
    });
    expect(projection.presence).toMatchObject({
      lastKnownState: 'present',
      state: 'unknown',
    });
    expect(projection.attention).toMatchObject({
      lastKnownState: 'observed',
      notificationType: 'permission_prompt',
      state: 'observed',
    });
    identity.close();
  });

  test('invalidates older activity and attention at newer native lifecycle transitions', () => {
    const { identity, observations, host } = setup();
    const key: NativeKey = {
      ...nativeKey(host.id),
      provider: 'claude',
    };
    const claudeEnvelope = (
      eventName: string,
      capturedAt: string,
      extra: Readonly<Record<string, unknown>> = {}
    ): NativeObservationEnvelope =>
      envelope(eventName, capturedAt, { source: 'claude', ...extra });
    observations
      .recordNativeObservation({
        envelope: claudeEnvelope('SessionStart', '2026-10-26T22:00:00.000Z'),
        nativeKey: key,
      })
      .unwrap();
    const activity = observations
      .recordNativeObservation({
        envelope: claudeEnvelope('PreToolUse', '2026-10-26T22:00:01.000Z'),
        nativeKey: key,
      })
      .unwrap();
    const attention = observations
      .recordNativeObservation({
        envelope: claudeEnvelope('Notification', '2026-10-26T22:00:01.500Z', {
          notification_type: 'permission_prompt',
        }),
        nativeKey: key,
      })
      .unwrap();
    const ended = observations
      .recordNativeObservation({
        envelope: claudeEnvelope('SessionEnd', '2026-10-26T22:00:02.000Z'),
        nativeKey: key,
      })
      .unwrap();
    expect(ended.conversationId).not.toBeNull();
    if (ended.conversationId === null) {
      return;
    }

    const endedProjection = observations
      .getProjection(ended.conversationId)
      .unwrap();
    expect(endedProjection.completion.state).toBe('exited');
    expect(endedProjection).toMatchObject({
      activity: {
        capturedAt: activity.capturedAt,
        lastKnownState: 'working',
        sequence: activity.sequence,
        state: 'unknown',
      },
      attention: {
        capturedAt: attention.capturedAt,
        lastKnownState: 'observed',
        notificationType: 'permission_prompt',
        sequence: attention.sequence,
        state: 'unknown',
      },
      health: 'healthy',
      presence: { lastKnownState: 'absent', state: 'absent' },
      task: { state: 'unknown' },
    });

    observations
      .recordNativeObservation({
        envelope: claudeEnvelope('SessionStart', '2026-10-26T22:00:03.000Z'),
        nativeKey: key,
      })
      .unwrap();
    const restarted = observations.getProjection(ended.conversationId).unwrap();
    expect(restarted.presence.state).toBe('present');
    expect(restarted.activity.state).toBe('unknown');
    expect(restarted.activity.lastKnownState).toBe('working');
    expect(restarted.attention.state).toBe('unknown');
    expect(restarted.attention.lastKnownState).toBe('observed');
    identity.close();
  });

  test('orders late lifecycle evidence by captured time and sequence ties', () => {
    const { identity, observations, host } = setup();
    const key: NativeKey = {
      ...nativeKey(host.id),
      nativeConversationId: 'late-session',
    };
    const lateEnvelope = (
      eventName: string,
      capturedAt: string
    ): NativeObservationEnvelope => ({
      ...envelope(eventName, capturedAt),
      session_id: 'late-session',
    });
    const activity = observations
      .recordNativeObservation({
        envelope: lateEnvelope('PreToolUse', '2026-10-26T22:00:10.000Z'),
        nativeKey: key,
      })
      .unwrap();
    observations
      .recordNativeObservation({
        envelope: lateEnvelope('SessionEnd', '2026-10-26T22:00:09.000Z'),
        nativeKey: key,
      })
      .unwrap();
    observations
      .recordNativeObservation({
        envelope: lateEnvelope('SessionStart', '2026-10-26T22:00:08.000Z'),
        nativeKey: key,
      })
      .unwrap();
    expect(activity.conversationId).not.toBeNull();
    if (activity.conversationId === null) {
      return;
    }
    const lateProjection = observations
      .getProjection(activity.conversationId)
      .unwrap();
    expect(lateProjection.activity.state).toBe('working');
    expect(
      readAgentTurn(observations, activity.conversationId, {
        blockId: null,
        states: null,
      })
    ).toEqual({ activity: 'working', ended: false });
    expect(lateProjection.presence).toMatchObject({
      capturedAt: '2026-10-26T22:00:09.000Z',
      lastKnownState: 'absent',
      state: 'absent',
    });

    const tiedStart = observations
      .recordNativeObservation({
        envelope: lateEnvelope('SessionStart', '2026-10-26T22:00:10.000Z'),
        nativeKey: key,
      })
      .unwrap();
    const tiedProjection = observations
      .getProjection(activity.conversationId)
      .unwrap();
    expect(tiedProjection.presence).toMatchObject({
      capturedAt: tiedStart.capturedAt,
      sequence: tiedStart.sequence,
      state: 'present',
    });
    expect(tiedProjection.activity).toMatchObject({
      capturedAt: activity.capturedAt,
      lastKnownState: 'working',
      sequence: activity.sequence,
      state: 'unknown',
    });
    identity.close();
  });

  test.each([
    ['PreToolUse', 'working'],
    ['Interrupt', 'interrupted'],
    ['Notification', 'blocked'],
  ] as const)(
    'respects %s recorded after a same-time SessionEnd',
    (event, state) => {
      const { identity, observations, host } = setup();
      try {
        const provider = event === 'Notification' ? 'claude' : 'codex';
        const key: NativeKey = { ...nativeKey(host.id), provider };
        const time = '2026-10-26T22:00:00.000Z';
        const record = (name: string) =>
          observations
            .recordNativeObservation({
              envelope: envelope(name, time, {
                source: provider,
                ...(name === 'Notification'
                  ? { notification_type: 'permission_prompt' }
                  : {}),
              }),
              nativeKey: key,
            })
            .unwrap();
        record('SessionEnd');
        const { conversationId } = record(event);
        if (conversationId === null) {
          throw new Error('Expected a registered conversation');
        }
        const live = { blockId: null, states: null };
        expect(readAgentTurn(observations, conversationId, live)).toEqual({
          activity: state,
          ended: false,
        });
        record('SessionEnd');
        expect(readAgentTurn(observations, conversationId, live)).toEqual({
          activity: 'exited',
          ended: true,
        });
      } finally {
        identity.close();
      }
    }
  );

  test('rolls identity, event, projection, receipt, and cursor back on a cursor fault', () => {
    const { identity, observations, host } = setup();
    const source = observations
      .ensureSource({
        hostId: host.id,
        key: 'codex-daily',
        path: '/capture/current.jsonl',
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap();
    observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 0,
        headFingerprint: 'head',
        inode: 'ino-1',
        length: 0,
        reason: 'initial',
        sourceId: source.id,
      })
      .unwrap();
    const database = identity.databaseConnection();
    database.run(`
      CREATE TRIGGER reject_observation_cursor
      BEFORE UPDATE OF cursor_offset ON observation_source_generations
      WHEN NEW.cursor_offset > 0
      BEGIN
        SELECT RAISE(ABORT, 'synthetic cursor failure');
      END
    `);

    const failed = observations.ingestSourceRecord(
      sourcePosition(source.id, 0, 100, 'record-1'),
      (transaction) =>
        transaction.recordNativeObservation({
          envelope: envelope('SessionStart', '2026-10-26T22:00:00.000Z'),
        })
    );
    expect(failed.isErr()).toBe(true);
    expect(identity.listConversations().unwrap()).toEqual([]);
    expect(observations.listProjections().unwrap()).toEqual([]);
    expect(
      observations.getSourceState(source.id).unwrap().generation
    ).toMatchObject({ cursorOffset: 0 });
    expect(
      database
        .query<{ count: number }, []>(
          'SELECT count(*) AS count FROM observation_events'
        )
        .get()?.count
    ).toBe(0);
    database.run('DROP TRIGGER reject_observation_cursor');
    expect(
      observations
        .ingestSourceRecord(
          sourcePosition(source.id, 0, 100, 'record-1'),
          (transaction) =>
            transaction.recordNativeObservation({
              envelope: envelope('SessionStart', '2026-10-26T22:00:00.000Z'),
            })
        )
        .unwrap().replayed
    ).toBe(false);
    identity.close();
  });
});

describe('observation uncertainty and reads', () => {
  test('recovers same-source historical gaps without clearing another source gap', () => {
    const { identity, observations, path, host } = setup();
    const makeSource = (key: string) =>
      observations
        .ensureSource({
          hostId: host.id,
          key,
          path: `/capture/${key}.jsonl`,
          profileKey: 'default',
          provider: 'codex',
        })
        .unwrap();
    const firstSource = makeSource('first-source');
    const secondSource = makeSource('second-source');
    for (const source of [firstSource, secondSource]) {
      observations
        .startSourceGeneration({
          device: 'dev-1',
          expectedGeneration: 0,
          headFingerprint: `head-${source.id}`,
          inode: `inode-${source.id}`,
          length: 0,
          reason: 'initial',
          sourceId: source.id,
        })
        .unwrap();
    }
    const observed = observations
      .ingestSourceRecord(
        sourcePosition(firstSource.id, 0, 100, 'initial-native'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('SessionStart', '2026-10-26T21:00:00.000Z'),
          })
      )
      .unwrap().value;
    expect(observed?.conversationId).not.toBeNull();
    if (observed === null || observed.conversationId === null) {
      return;
    }
    observations
      .ingestSourceRecord(
        sourcePosition(secondSource.id, 0, 100, 'associate-second-source'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('PreToolUse', '2026-10-26T21:00:01.000Z'),
          })
      )
      .unwrap();
    observations
      .ingestSourceRecord(
        sourcePosition(firstSource.id, 100, 120, 'first-gap'),
        (transaction) =>
          transaction.recordGap({
            capturedAt: '2026-10-26T22:00:00.000Z',
            reason: 'malformed_record',
          })
      )
      .unwrap();
    observations
      .ingestSourceRecord(
        sourcePosition(secondSource.id, 100, 200, 'other-source-valid'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('PostToolUse', '2026-10-26T23:00:00.000Z'),
          })
      )
      .unwrap();
    expect(
      observations.getProjection(observed.conversationId).unwrap().health
    ).toBe('degraded');

    const secondGap = observations
      .ingestSourceRecord(
        sourcePosition(secondSource.id, 200, 220, 'second-gap'),
        (transaction) =>
          transaction.recordGap({
            capturedAt: '2026-10-26T22:30:00.000Z',
            reason: 'malformed_record',
          })
      )
      .unwrap().value;
    expect(secondGap).not.toBeNull();
    if (secondGap === null) {
      return;
    }
    observations
      .ingestSourceRecord(
        sourcePosition(firstSource.id, 120, 220, 'same-source-valid'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('Stop', '2026-10-26T21:00:03.000Z'),
          })
      )
      .unwrap();
    expect(
      observations.getProjection(observed.conversationId).unwrap()
    ).toMatchObject({
      health: 'degraded',
      lastGapSequence: secondGap.sequence,
    });

    const database = identity.databaseConnection();
    database.run('DROP TABLE observation_projection_gaps');
    database.run('DELETE FROM schema_migrations WHERE version = 5');
    database.run(
      `UPDATE observation_projections
       SET health = 'healthy', degraded_at = NULL, last_gap_sequence = NULL`
    );
    identity.close();

    const reopenedIdentity = openIdentityStore(
      path,
      identityDependencies(identifiers(), () => '2026-10-26T22:00:00.000Z')
    ).unwrap();
    const reopened = new ObservationStore(reopenedIdentity, {
      clock: () => '2026-10-26T22:00:00.000Z',
      staleAfterMs: 60_000,
    });
    expect(
      reopened.getProjection(observed.conversationId).unwrap()
    ).toMatchObject({
      health: 'degraded',
      lastGapSequence: secondGap.sequence,
    });
    reopened
      .ingestSourceRecord(
        sourcePosition(secondSource.id, 220, 320, 'second-source-recovery'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('Stop', '2026-10-26T21:00:04.000Z'),
          })
      )
      .unwrap();
    expect(
      reopened.getProjection(observed.conversationId).unwrap().health
    ).toBe('healthy');
    reopenedIdentity.close();
  });

  test('recovers from a source replacement when the new generation yields valid evidence', () => {
    const { identity, observations, host } = setup();
    const source = observations
      .ensureSource({
        hostId: host.id,
        key: 'rotating-source',
        path: '/capture/rotating.jsonl',
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap();
    observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 0,
        headFingerprint: 'head-1',
        inode: 'inode-1',
        length: 0,
        reason: 'initial',
        sourceId: source.id,
      })
      .unwrap();
    const observed = observations
      .ingestSourceRecord(
        sourcePosition(source.id, 0, 100, 'generation-one'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('SessionStart', '2026-10-26T21:00:00.000Z'),
          })
      )
      .unwrap().value;
    expect(observed?.conversationId).not.toBeNull();
    if (observed === null || observed.conversationId === null) {
      return;
    }
    observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 1,
        headFingerprint: 'head-2',
        inode: 'inode-2',
        length: 0,
        reason: 'source_replaced',
        sourceId: source.id,
      })
      .unwrap();
    expect(
      observations.getProjection(observed.conversationId).unwrap().health
    ).toBe('degraded');

    observations
      .ingestSourceRecord(
        sourcePosition(source.id, 0, 100, 'generation-two', 2),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('Stop', '2026-10-26T21:00:01.000Z'),
          })
      )
      .unwrap();
    expect(
      observations.getProjection(observed.conversationId).unwrap().health
    ).toBe('healthy');
    identity.close();
  });

  test('preserves last facts across gaps and reports stale state as unknown, not disconnected', () => {
    const { identity, observations, path, host } = setup();
    const start = observations
      .recordNativeObservation({
        envelope: envelope('SessionStart', '2026-10-26T22:00:00.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    expect(start.conversationId).not.toBeNull();
    if (start.conversationId === null) {
      return;
    }

    observations
      .recordDisconnect({
        capturedAt: '2026-10-26T22:00:10.000Z',
        conversationId: start.conversationId,
      })
      .unwrap();
    const degraded = observations.getProjection(start.conversationId).unwrap();
    expect(degraded.health).toBe('degraded');
    expect(degraded.presence).toMatchObject({
      lastKnownState: 'present',
      state: 'unknown',
    });

    observations
      .recordNativeObservation({
        envelope: envelope('PreToolUse', '2026-10-26T22:00:05.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    expect(
      observations.getProjection(start.conversationId).unwrap().health
    ).toBe('degraded');

    observations
      .recordNativeObservation({
        envelope: envelope('PreToolUse', '2026-10-26T22:00:20.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    expect(
      observations.getProjection(start.conversationId).unwrap().health
    ).toBe('healthy');

    observations
      .recordDisconnect({
        capturedAt: '2026-10-26T22:00:15.000Z',
        conversationId: start.conversationId,
      })
      .unwrap();
    expect(
      observations.getProjection(start.conversationId).unwrap().health
    ).toBe('healthy');

    const database = identity.databaseConnection();
    database.run('DROP TABLE observation_projection_gaps');
    database.run('DELETE FROM schema_migrations WHERE version = 5');
    identity.close();
    const reopenedIdentity = openIdentityStore(
      path,
      identityDependencies(identifiers(), () => '2026-10-26T22:02:00.000Z')
    ).unwrap();
    const reopened = new ObservationStore(reopenedIdentity, {
      clock: () => '2026-10-26T22:02:00.000Z',
      staleAfterMs: 60_000,
    });
    expect(reopened.getProjection(start.conversationId).unwrap().health).toBe(
      'healthy'
    );

    const stale = reopened.getProjection(start.conversationId).unwrap();
    expect(stale.freshness).toMatchObject({ ageMs: 100_000, stale: true });
    expect(stale.presence).toMatchObject({
      lastKnownState: 'present',
      state: 'unknown',
    });
    expect(stale.presence.state).not.toBe('absent');
    reopenedIdentity.close();
  });

  test('records source replacement as a gap without consuming the new generation cursor and survives reopen', () => {
    const { identity, observations, path, host } = setup();
    const source = observations
      .ensureSource({
        hostId: host.id,
        key: 'codex-daily',
        path: '/capture/current.jsonl',
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap();
    observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 0,
        headFingerprint: '4096:head-one',
        inode: 'ino-1',
        length: 0,
        reason: 'initial',
        sourceId: source.id,
      })
      .unwrap();
    const start = observations
      .ingestSourceRecord(
        sourcePosition(source.id, 0, 100, 'record-one'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('SessionStart', '2026-10-26T22:00:00.000Z'),
          })
      )
      .unwrap().value;
    expect(start?.conversationId).not.toBeNull();
    if (start?.conversationId === null || start === null) {
      return;
    }
    const replacement = observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 1,
        headFingerprint: '4096:head-two',
        inode: 'ino-2',
        length: 50,
        reason: 'source_replaced',
        sourceId: source.id,
      })
      .unwrap();
    expect(replacement).toMatchObject({ cursorOffset: 0, generation: 2 });
    expect(
      observations.getProjection(start.conversationId).unwrap()
    ).toMatchObject({
      health: 'degraded',
      presence: { lastKnownState: 'present', state: 'unknown' },
    });
    expect(
      observations
        .listTimeline({ conversationId: start.conversationId })
        .unwrap()
        .events.map((event) => event.eventName)
    ).toEqual(['SessionStart', 'source_replaced']);

    identity.close();
    const reopenedIdentity = openIdentityStore(
      path,
      identityDependencies(identifiers(), () => '2026-10-26T22:00:30.000Z')
    ).unwrap();
    const reopened = new ObservationStore(reopenedIdentity, {
      clock: () => '2026-10-26T22:00:30.000Z',
      staleAfterMs: 60_000,
    });
    expect(
      reopened.getSourceState(source.id).unwrap().generation
    ).toMatchObject({
      cursorOffset: 0,
      generation: 2,
    });
    expect(reopened.getProjection(start.conversationId).unwrap().health).toBe(
      'degraded'
    );
    reopenedIdentity.close();
  });

  test('holds a stable through-sequence snapshot across timeline pages', () => {
    const { identity, observations, host } = setup();
    const first = observations
      .recordNativeObservation({
        envelope: envelope('SessionStart', '2026-10-26T22:00:00.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    observations
      .recordNativeObservation({
        envelope: envelope('PreToolUse', '2026-10-26T22:00:01.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    observations
      .recordNativeObservation({
        envelope: envelope('PostToolUse', '2026-10-26T22:00:02.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    expect(first.conversationId).not.toBeNull();
    if (first.conversationId === null) {
      return;
    }
    const pageOne = observations
      .listTimeline({ conversationId: first.conversationId, limit: 2 })
      .unwrap();
    expect(pageOne.events).toHaveLength(2);
    expect(pageOne.nextAfterSequence).not.toBeNull();

    observations
      .recordNativeObservation({
        envelope: envelope('Stop', '2026-10-26T22:00:03.000Z'),
        nativeKey: nativeKey(host.id),
      })
      .unwrap();
    const pageTwo = observations
      .listTimeline({
        afterSequence: pageOne.nextAfterSequence ?? 0,
        conversationId: first.conversationId,
        limit: 2,
        throughSequence: pageOne.throughSequence,
      })
      .unwrap();
    expect(pageTwo.events.map((event) => event.eventName)).toEqual([
      'PostToolUse',
    ]);
    const fresh = observations
      .listTimeline({ conversationId: first.conversationId })
      .unwrap();
    expect(fresh.events).toHaveLength(4);
    const futureSnapshot = observations.listTimeline({
      conversationId: first.conversationId,
      throughSequence: fresh.throughSequence + 1,
    });
    expect(futureSnapshot.isErr()).toBe(true);
    if (futureSnapshot.isErr()) {
      expect(futureSnapshot.error).toBeInstanceOf(ValidationError);
    }
    identity.close();
  });

  test('does not attribute source gaps from before a conversation was first observed', () => {
    const { identity, observations, host } = setup();
    const source = observations
      .ensureSource({
        hostId: host.id,
        key: 'codex-daily',
        path: '/capture/current.jsonl',
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap();
    observations
      .startSourceGeneration({
        device: 'dev-1',
        expectedGeneration: 0,
        headFingerprint: '4096:head',
        inode: 'ino-1',
        length: 0,
        reason: 'initial',
        sourceId: source.id,
      })
      .unwrap();
    observations
      .ingestSourceRecord(
        sourcePosition(source.id, 0, 20, 'gap-before-discovery'),
        (transaction) =>
          transaction.recordGap({
            capturedAt: '2026-10-26T22:00:00.000Z',
            reason: 'malformed_record',
          })
      )
      .unwrap();
    const observed = observations
      .ingestSourceRecord(
        sourcePosition(source.id, 20, 100, 'native-discovery'),
        (transaction) =>
          transaction.recordNativeObservation({
            envelope: envelope('SessionStart', '2026-10-26T22:00:01.000Z'),
          })
      )
      .unwrap().value;
    expect(observed?.conversationId).not.toBeNull();
    if (observed?.conversationId === null || observed === null) {
      return;
    }
    observations
      .ingestSourceRecord(
        sourcePosition(source.id, 100, 120, 'gap-after-discovery'),
        (transaction) =>
          transaction.recordGap({
            capturedAt: '2026-10-26T22:00:02.000Z',
            reason: 'malformed_record',
          })
      )
      .unwrap();

    const firstPage = observations
      .listTimeline({ conversationId: observed.conversationId, limit: 1 })
      .unwrap();
    expect(firstPage.events.map((event) => event.eventName)).toEqual([
      'SessionStart',
    ]);
    expect(firstPage.nextAfterSequence).not.toBeNull();
    const secondPage = observations
      .listTimeline({
        afterSequence: firstPage.nextAfterSequence ?? 0,
        conversationId: observed.conversationId,
        limit: 1,
        throughSequence: firstPage.throughSequence,
      })
      .unwrap();
    expect(secondPage.events.map((event) => event.eventName)).toEqual([
      'malformed_record',
    ]);
    expect(secondPage.nextAfterSequence).toBeNull();

    observations
      .ingestSourceRecord(
        sourcePosition(source.id, 120, 140, 'later-gap'),
        (transaction) =>
          transaction.recordGap({
            capturedAt: '2026-10-26T22:00:03.000Z',
            reason: 'malformed_record',
          })
      )
      .unwrap();
    expect(
      observations
        .listTimeline({
          afterSequence: secondPage.events.at(-1)?.sequence ?? 0,
          conversationId: observed.conversationId,
          throughSequence: firstPage.throughSequence,
        })
        .unwrap().events
    ).toEqual([]);
    expect(
      observations
        .listTimeline({ conversationId: observed.conversationId })
        .unwrap()
        .events.map((event) => event.eventName)
    ).toEqual(['SessionStart', 'malformed_record', 'malformed_record']);
    identity.close();
  });

  test('validates unbound Rex evidence and fences observe-only bindings', () => {
    const { identity, observations, host } = setup();
    const key = nativeKey(host.id);
    const { conversation } = identity.registerConversation(key).unwrap();
    const rexInput = {
      corroborated: false,
      expectedGeneration: 0,
      nativeKey: key,
      processPid: 42,
      rexBlockId: 'block-1',
      rexInstanceId: 'instance-1',
      rexServer: 'studio-rex',
      rexSessionId: 'session-1',
    };
    const unverified = observations.recordRexObservation(rexInput).unwrap();
    expect(unverified).toMatchObject({ binding: null, verified: false });
    expect(unverified.event.kind).toBe('gap');
    expect(identity.currentBinding(conversation.id).unwrap()).toBeNull();

    const corroborated = observations
      .recordRexObservation({ ...rexInput, corroborated: true })
      .unwrap();
    expect(corroborated.verified).toBe(true);
    expect(corroborated.binding).toMatchObject({
      authority: 'observe',
      generation: 1,
    });
    const uncorroboratedReplay = observations
      .recordRexObservation({
        ...rexInput,
        expectedGeneration: 1,
      })
      .unwrap();
    expect(uncorroboratedReplay).toMatchObject({
      binding: corroborated.binding,
      verified: false,
    });
    expect(uncorroboratedReplay.event).toMatchObject({
      eventName: 'unverified_rex_binding',
      kind: 'gap',
    });
    expect(identity.currentBinding(conversation.id).unwrap()).toEqual(
      corroborated.binding
    );
    expect(
      observations.getProjection(conversation.id).unwrap().presence.state
    ).toBe('unknown');
    const stale = observations.recordRexObservation({
      ...rexInput,
      corroborated: true,
      expectedGeneration: 0,
      rexBlockId: 'block-2',
    });
    expect(stale.isErr()).toBe(true);
    if (stale.isErr()) {
      expect(stale.error).toBeInstanceOf(ConflictError);
    }
    expect(identity.currentBinding(conversation.id).unwrap()).toEqual(
      corroborated.binding
    );
    identity.close();
  });

  test('advances projection sequence for Rex evidence without refreshing native state', () => {
    const { identity, observations, setNow, host } = setup();
    const key = nativeKey(host.id);
    const native = observations
      .recordNativeObservation({
        envelope: envelope('SessionStart', '2026-10-26T22:00:00.000Z'),
        nativeKey: key,
      })
      .unwrap();
    expect(native.conversationId).not.toBeNull();
    if (native.conversationId === null) {
      return;
    }
    const before = observations.getProjection(native.conversationId).unwrap();
    setNow('2026-10-26T22:00:30.000Z');

    const rex = observations
      .recordRexObservation({
        corroborated: true,
        expectedGeneration: 0,
        nativeKey: key,
        processPid: 42,
        rexBlockId: 'block-1',
        rexInstanceId: 'instance-1',
        rexServer: 'studio-rex',
        rexSessionId: 'session-1',
      })
      .unwrap();
    const after = observations.getProjection(native.conversationId).unwrap();

    expect(after.lastSequence).toBe(rex.event.sequence);
    expect(after.activity).toEqual(before.activity);
    expect(after.attention).toEqual(before.attention);
    expect(after.presence).toEqual(before.presence);
    expect(after.freshness.capturedAt).toBe(before.freshness.capturedAt);
    expect(after.freshness.ageMs).toBe(30_000);
    identity.close();
  });

  test('applies observation migration two by exact presence even when a future version exists', () => {
    const path = temporaryDatabase();
    const identity = openIdentityStore(
      path,
      identityDependencies(identifiers(), () => '2026-10-26T22:00:00.000Z')
    ).unwrap();
    identity
      .databaseConnection()
      .run(
        "INSERT INTO schema_migrations(version, applied_at) VALUES (3, 'future')"
      );

    const observations = new ObservationStore(identity);

    expect(
      identity
        .databaseConnection()
        .query<{ present: number }, []>(
          'SELECT 1 AS present FROM schema_migrations WHERE version = 2'
        )
        .get()
    ).toEqual({ present: 1 });
    expect(observations.listProjections().unwrap()).toEqual([]);
    identity.close();
  });
});
