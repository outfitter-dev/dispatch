import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HostedLinkTarget } from '../src/hosted/session-links.js';
import { createHostedSessionLinks } from '../src/hosted/session-links.js';

const principal = { actorId: 'owner', grantId: 'grant', tenantId: 'tenant' };
const route = {
  bindingGeneration: 1,
  conversationId: 'conversation-a',
  routeFingerprint: 'opaque-route-a',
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
  const held = await links.begin(principal, 'hint-a', route.conversationId);
  expect(sends).toBe(1);
  links.operator.reconcileDelivery(
    held.id,
    'not_submitted',
    'operator-checked'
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
  await links.begin(
    principal,
    'hint-a',
    route.conversationId,
    first.capability
  );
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
    deliverChallenge: (_target: HostedLinkTarget, value: string) => {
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

test('a copied marker cannot replace a sibling link or revoke its capability', async () => {
  const database = new Database(':memory:');
  const codes = new Map<string, string>();
  const links = createHostedSessionLinks(database, {
    deliverChallenge: (target, code) => {
      codes.set(target.conversationId, code);
      return Promise.resolve();
    },
    resolveTarget: (_principal, conversationId) => ({
      ...route,
      conversationId,
      routeFingerprint: conversationId,
    }),
  });
  const victim = await links.begin(principal, 'copied-hint', 'victim');
  const victimProof = links.confirm(
    principal,
    'copied-hint',
    codes.get('victim') ?? ''
  );
  await expect(links.begin(principal, 'copied-hint', 'victim')).rejects.toThrow(
    'existing_link'
  );
  await links.begin(principal, 'copied-hint', 'attacker');
  const attackerProof = links.confirm(
    principal,
    'copied-hint',
    codes.get('attacker') ?? ''
  );
  expect(
    links.authorize(principal, 'copied-hint', victimProof.capability)
      .conversationId
  ).toBe('victim');
  expect(
    links.authorize(principal, 'copied-hint', attackerProof.capability)
      .conversationId
  ).toBe('attacker');
  links.operator.revokeLink(victim.id, 'operator-relink');
  expect(() =>
    links.authorize(principal, 'copied-hint', victimProof.capability)
  ).toThrow('unlinked_session');
  await links.begin(principal, 'copied-hint', 'victim');
  database.close();
});

test('holds interrupted delivery after restart until an explicit operator disposition', async () => {
  const database = new Database(':memory:');
  let now = 1000;
  let sends = 0;
  const deferred = Promise.withResolvers<null>();
  const dependencies = {
    clock: () => now,
    deliverChallenge: async (_target: HostedLinkTarget, _code: string) => {
      sends += 1;
      await deferred.promise;
    },
    resolveTarget: () => route,
  };
  const first = createHostedSessionLinks(database, dependencies);
  const delivery = first.begin(principal, 'hint', route.conversationId);
  now += 300_001;
  const restarted = createHostedSessionLinks(database, dependencies);
  const held = await restarted.begin(principal, 'hint', route.conversationId);
  expect(held.delivery).toBe('submitting');
  expect(sends).toBe(1);
  restarted.operator.reconcileDelivery(
    held.id,
    'not_submitted',
    'operator-reconcile'
  );
  deferred.resolve(null);
  await delivery;
  expect(
    database
      .query<{ delivery: string }, [string]>(
        'SELECT delivery FROM hosted_session_links WHERE id = ?'
      )
      .get(held.id)?.delivery
  ).toBe('not_submitted');
  database.close();
});

test('expired capability permits fresh proof without reviving the old credential', async () => {
  const database = new Database(':memory:');
  let now = 1000;
  const codes: string[] = [];
  const links = createHostedSessionLinks(database, {
    clock: () => now,
    deliverChallenge: (_target, code) => {
      codes.push(code);
      return Promise.resolve();
    },
    resolveTarget: () => route,
  });
  try {
    const original = await links.begin(principal, 'hint', route.conversationId);
    const originalCode = codes[0] ?? '';
    const first = links.confirm(principal, 'hint', originalCode);
    await expect(
      links.begin(principal, 'hint', route.conversationId)
    ).rejects.toThrow('existing_link');
    now = first.expiresAt;
    const fresh = await links.begin(principal, 'hint', route.conversationId);
    expect(fresh.id).not.toBe(original.id);
    expect(codes).toHaveLength(2);
    expect(() => links.authorize(principal, 'hint', first.capability)).toThrow(
      'unlinked_session'
    );
    expect(() => links.confirm(principal, 'hint', originalCode)).toThrow(
      'challenge_consumed'
    );
    expect(() => links.confirm(principal, 'sibling', codes[1] ?? '')).toThrow(
      'wrong_caller'
    );
    const second = links.confirm(principal, 'hint', codes[1] ?? '');
    expect(
      links.authorize(principal, 'hint', second.capability).conversationId
    ).toBe(route.conversationId);
    expect(() => links.authorize(principal, 'hint', first.capability)).toThrow(
      'unlinked_session'
    );
  } finally {
    database.close();
  }
});

test('expired capability does not release an unresolved replacement challenge', async () => {
  const database = new Database(':memory:');
  let now = 1000;
  const codes: string[] = [];
  const links = createHostedSessionLinks(database, {
    clock: () => now,
    deliverChallenge: (_target, code) => {
      codes.push(code);
      return Promise.reject(new Error('unknown submission'));
    },
    resolveTarget: () => route,
  });
  try {
    await links.begin(principal, 'hint', route.conversationId);
    const first = links.confirm(principal, 'hint', codes[0] ?? '');
    const replacement = await links.begin(
      principal,
      'hint',
      route.conversationId,
      first.capability
    );
    now = first.expiresAt;
    const held = await links.begin(principal, 'hint', route.conversationId);
    expect(held).toEqual(replacement);
    expect(held.delivery).toBe('unknown');
    expect(codes).toHaveLength(2);
    expect(() => links.confirm(principal, 'hint', codes[1] ?? '')).toThrow(
      'challenge_expired'
    );
  } finally {
    database.close();
  }
});
