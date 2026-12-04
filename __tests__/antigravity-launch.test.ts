import { expect, test } from 'bun:test';

import { AcpSessionNotCreatedError } from '../src/providers/acp-client.js';
import {
  launchAntigravity,
  readAntigravity,
} from '../src/runtime/antigravity.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const fixture = () => {
  const db = openIdentityStore(':memory:').unwrap();
  const stationId = db.ensureStation({ name: 'local' }).unwrap().id;
  return {
    db,
    request: {
      cwd: '/tmp',
      executable: '/bin/agy',
      name: 'review',
      profile: 'dispatch-test',
      stationId,
    },
  };
};

test('reserves a name before launch and reloads the same ACP identity', async () => {
  const { db, request } = fixture();
  try {
    const opened: (string | undefined)[] = [];
    const connect = async (id?: string) => {
      expect(
        readAntigravity(db, request.stationId, request.name).unwrap().state
      ).toBe(id === undefined ? 'pending' : 'loading');
      const contender = await launchAntigravity(db, request, connect);
      expect(contender.isErr()).toBe(true);
      opened.push(id);
      return id ?? 'native:test-session';
    };
    const firstResult = await launchAntigravity(db, request, connect);
    const first = firstResult.unwrap();
    const secondResult = await launchAntigravity(db, request, connect);
    const second = secondResult.unwrap();
    expect(first.provider).toBe('antigravity');
    expect(first.id).toStartWith('rs_');
    expect(second).toEqual({ ...first, created: false });
    expect(opened).toEqual([undefined, 'native:test-session']);
    const mismatch = await launchAntigravity(
      db,
      { ...request, profile: 'different' },
      connect
    );
    expect(mismatch.isErr()).toBe(true);
  } finally {
    db.close();
  }
});

test('holds an uncertain creation and never submits a second create', async () => {
  const { db, request } = fixture();
  try {
    let calls = 0;
    const fail = async () => {
      calls += 1;
      await Promise.resolve();
      throw new Error('connection closed');
    };
    const failed = await launchAntigravity(db, request, fail);
    const retry = await launchAntigravity(db, request, fail);
    expect(failed.isErr()).toBe(true);
    expect(retry.isErr()).toBe(true);
    expect(calls).toBe(1);
    expect(
      readAntigravity(db, request.stationId, request.name).unwrap().state
    ).toBe('pending');
  } finally {
    db.close();
  }
});

test('releases a name after a confirmed pre-create failure', async () => {
  const { db, request } = fixture();
  try {
    const rejected = await launchAntigravity(db, request, async () => {
      await Promise.resolve();
      throw new AcpSessionNotCreatedError(
        'The ACP agent does not advertise session loading'
      );
    });
    expect(rejected.isErr()).toBe(true);
    expect(readAntigravity(db, request.stationId, request.name).isErr()).toBe(
      true
    );
    const retried = await launchAntigravity(db, request, (id) => {
      expect(id).toBeUndefined();
      return Promise.resolve('native-test-session');
    });
    expect(retried.unwrap().created).toBe(true);
  } finally {
    db.close();
  }
});
