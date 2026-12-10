import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHostedSessionLinks } from '../src/hosted/session-links.js';

const principal = { actorId: 'owner', grantId: 'grant', tenantId: 'tenant' };
const route = {
  bindingGeneration: 1,
  conversationId: 'conversation-a',
  nativeSessionId: 'session-a',
  state: 'active' as const,
};

test('requires an independent capability across reconnect and scopes it to the grant', async () => {
  const database = new Database(':memory:');
  const delivered: string[] = [];
  const links = createHostedSessionLinks(database, {
    deliverChallenge: (_route, code) => {
      delivered.push(code);
      return Promise.resolve();
    },
    resolveTarget: () => route,
  });
  const started = await links.begin(principal, 'hint-a', route.conversationId);
  expect(delivered).toHaveLength(1);
  const repeated = await links.begin(principal, 'hint-a', route.conversationId);
  expect(repeated.id).toBe(started.id);
  expect(delivered).toHaveLength(1);
  const code = delivered[0] ?? '';
  expect(code.length).toBeGreaterThan(20);
  expect(() => links.confirm(principal, 'hint-b', code)).toThrow(
    'wrong_caller'
  );
  const { capability } = links.confirm(principal, 'hint-a', code);
  expect(() => links.confirm(principal, 'hint-a', code)).toThrow(
    'challenge_consumed'
  );
  expect(() => links.authorize(principal, 'hint-a', 'forged')).toThrow(
    'unlinked_session'
  );
  expect(() =>
    links.authorize({ ...principal, grantId: 'other' }, 'hint-a', capability)
  ).toThrow('unlinked_session');
  expect(links.authorize(principal, 'hint-a', capability).conversationId).toBe(
    route.conversationId
  );
  const reopened = createHostedSessionLinks(database, {
    deliverChallenge: () => Promise.resolve(),
    resolveTarget: () => route,
  });
  expect(
    reopened.authorize(principal, 'hint-a', capability).conversationId
  ).toBe(route.conversationId);
  expect(() => reopened.authorize(principal, 'hint-b', capability)).toThrow(
    'unlinked_session'
  );
  database.close();
});

test('rejects expired challenges and changed enrollment and never blindly repeats unknown delivery', async () => {
  const database = new Database(':memory:');
  let now = 1000;
  let current = { ...route };
  let code = '';
  let sends = 0;
  const links = createHostedSessionLinks(database, {
    clock: () => now,
    deliverChallenge: (_route, value) => {
      code = value;
      sends += 1;
      return Promise.reject(new Error('uncertain'));
    },
    resolveTarget: () => current,
  });
  const started = await links.begin(principal, 'hint-a', route.conversationId);
  expect(started.delivery).toBe('unknown');
  await links.begin(principal, 'hint-a', route.conversationId);
  expect(sends).toBe(1);
  now += 300_001;
  expect(() => links.confirm(principal, 'hint-a', code)).toThrow(
    'challenge_expired'
  );
  await links.begin(principal, 'hint-a', route.conversationId);
  current = { ...route, bindingGeneration: 2 };
  expect(() => links.confirm(principal, 'hint-a', code)).toThrow(
    'relink_required'
  );
  database.close();
});

test('checks current enrollment on every private call and expires capabilities', async () => {
  const database = new Database(':memory:');
  let now = 1000;
  let enrolled = true;
  let generation = 1;
  let state: 'active' | 'relink_required' = 'active';
  let code = '';
  const links = createHostedSessionLinks(database, {
    clock: () => now,
    deliverChallenge: (_target, value) => {
      code = value;
      return Promise.resolve();
    },
    resolveTarget: () => {
      if (!enrolled) {
        throw new Error('target_forbidden');
      }
      return { ...route, bindingGeneration: generation, state };
    },
  });
  await links.begin(principal, 'hint-a', route.conversationId);
  const first = links.confirm(principal, 'hint-a', code);
  generation = 2;
  expect(() => links.authorize(principal, 'hint-a', first.capability)).toThrow(
    'relink_required'
  );
  await links.begin(principal, 'hint-a', route.conversationId);
  const second = links.confirm(principal, 'hint-a', code);
  expect(() => links.authorize(principal, 'hint-a', first.capability)).toThrow(
    'unlinked_session'
  );
  expect(
    links.authorize(principal, 'hint-a', second.capability).bindingGeneration
  ).toBe(2);
  state = 'relink_required';
  expect(() => links.authorize(principal, 'hint-a', second.capability)).toThrow(
    'relink_required'
  );
  expect(() => links.renew(principal, 'hint-a', second.capability)).toThrow(
    'relink_required'
  );
  state = 'active';
  enrolled = false;
  expect(() => links.authorize(principal, 'hint-a', second.capability)).toThrow(
    'target_forbidden'
  );
  enrolled = true;
  now = second.expiresAt;
  expect(() => links.authorize(principal, 'hint-a', second.capability)).toThrow(
    'unlinked_session'
  );
  database.close();
});

test('persists hashed proof across database restart without persisting credentials', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-session-links-'));
  const path = join(directory, 'links.sqlite');
  let database = new Database(path);
  let code = '';
  const dependencies = {
    deliverChallenge: (_target: typeof route, value: string) => {
      code = value;
      return Promise.resolve();
    },
    resolveTarget: () => route,
  };
  try {
    const first = createHostedSessionLinks(database, dependencies);
    await first.begin(principal, 'private-hint', route.conversationId);
    const confirmed = first.confirm(principal, 'private-hint', code);
    const persisted = JSON.stringify(
      database.query('SELECT * FROM hosted_session_links').all()
    );
    expect(persisted).not.toContain(code);
    expect(persisted).not.toContain(confirmed.capability);
    expect(persisted).not.toContain('private-hint');
    database.close();
    database = new Database(path);
    const restarted = createHostedSessionLinks(database, dependencies);
    expect(
      restarted.authorize(principal, 'private-hint', confirmed.capability)
        .conversationId
    ).toBe(route.conversationId);
    expect(() =>
      restarted.authorize(
        { ...principal, tenantId: 'other-tenant' },
        'private-hint',
        confirmed.capability
      )
    ).toThrow('unlinked_session');
    expect(() =>
      restarted.authorize(
        { ...principal, actorId: 'other-actor' },
        'private-hint',
        confirmed.capability
      )
    ).toThrow('unlinked_session');
  } finally {
    database.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test('renews an existing capability out of band while rechecking grant and route', async () => {
  const database = new Database(':memory:');
  let now = 1000;
  let code = '';
  let sends = 0;
  const links = createHostedSessionLinks(database, {
    clock: () => now,
    deliverChallenge: (_target, value) => {
      code = value;
      sends += 1;
      return Promise.resolve();
    },
    resolveTarget: () => route,
  });
  await links.begin(principal, 'hint-a', route.conversationId);
  const confirmed = links.confirm(principal, 'hint-a', code);
  now += 1000;
  expect(() => links.renew(principal, 'hint-a', 'forged')).toThrow(
    'unlinked_session'
  );
  const renewed = links.renew(principal, 'hint-a', confirmed.capability);
  expect(renewed.expiresAt).toBeGreaterThan(confirmed.expiresAt);
  expect(links.renew(principal, 'hint-a', confirmed.capability)).toEqual(
    renewed
  );
  now = confirmed.expiresAt;
  expect(
    links.authorize(principal, 'hint-a', confirmed.capability).conversationId
  ).toBe(route.conversationId);
  expect(sends).toBe(1);
  database.close();
});
