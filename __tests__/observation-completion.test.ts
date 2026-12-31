import { expect, test } from 'bun:test';

import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const at = (second: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const setup = () => {
  const identity = openIdentityStore(':memory:').unwrap();
  const store = new ObservationStore(identity, {
    clock: () => at(10),
  });
  const nativeKey = {
    hostId: identity.ensureHost({ name: 'local' }).unwrap().id,
    nativeConversationId: 'test-session',
    profileKey: 'default',
    provider: 'claude' as const,
  };
  const record = (event: string, second: number) => {
    const { conversationId } = store
      .recordNativeObservation({
        envelope: {
          captured_at: at(second),
          hook_event_name: event,
          schema_version: 1,
          session_id: nativeKey.nativeConversationId,
          source: nativeKey.provider,
        },
        nativeKey,
      })
      .unwrap();
    return store.getProjection(conversationId ?? '').unwrap();
  };
  return { identity, record };
};

test('a Stop after resume cannot complete work from the previous session', () => {
  const { identity, record } = setup();
  try {
    record('SessionStart', 0);
    record('UserPromptSubmit', 1);
    record('SessionEnd', 2);
    expect(record('SessionStart', 3).activity).toMatchObject({
      lastKnownState: 'working',
      state: 'unknown',
    });
    expect(record('Stop', 4).completion).toEqual({
      completionSeq: 0,
      lastSeenCompletionSeq: 0,
      state: 'idle',
    });
    record('UserPromptSubmit', 5);
    expect(record('Stop', 6).completion.state).toBe('done');
    expect(record('Stop', 7).completion.completionSeq).toBe(1);
  } finally {
    identity.close();
  }
});

test('an end invalidates earlier work even at the same capture time', () => {
  const { identity, record } = setup();
  try {
    record('PreToolUse', 1);
    record('SessionEnd', 1);
    expect(record('Stop', 2).completion.completionSeq).toBe(0);
    expect(record('SessionStart', 3).completion.state).toBe('idle');
  } finally {
    identity.close();
  }
});

test('a late start cannot suppress newer work or clear unseen completions', () => {
  const { identity, record } = setup();
  try {
    record('UserPromptSubmit', 2);
    record('SessionStart', 1);
    expect(record('Stop', 3).completion.completionSeq).toBe(1);
    record('SessionStart', 4);
    record('PreToolUse', 4);
    expect(record('Stop', 5).completion).toEqual({
      completionSeq: 2,
      lastSeenCompletionSeq: 0,
      state: 'done',
    });
  } finally {
    identity.close();
  }
});
