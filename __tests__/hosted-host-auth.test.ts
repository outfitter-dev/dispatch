import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';

import {
  createHostAuthenticator,
  eligibleHosts,
} from '../src/hosted/host-auth.js';

test('host authentication pins identity and rechecks revocation and expiry', () => {
  const token = randomUUID();
  let now = 1000;
  let records = [
    {
      expiresAt: 2000,
      host: {
        hostId: 'studio',
        incarnation: 'generation-one',
        tenantId: 'tenant',
      },
      tokenHash: createHash('sha256').update(token).digest('hex'),
    },
  ];
  const authenticate = createHostAuthenticator(
    () => records,
    () => now
  );
  const request = new Request('https://relay.example/hosts/studio/connect', {
    headers: { authorization: `Bearer ${token}` },
  });
  const session = authenticate(request);
  expect(session?.host).toEqual(records[0]?.host);
  expect(() => session?.assertCurrent()).not.toThrow();
  expect(authenticate(new Request(request.url))).toBeNull();
  expect(
    authenticate(
      new Request(request.url, { headers: { authorization: 'Bearer invalid' } })
    )
  ).toBeNull();
  const [original] = records;
  if (!original) {
    throw new Error('fixture_missing');
  }
  records.push({ ...original, host: { ...original.host, tenantId: 'other' } });
  expect(authenticate(request)).toBeNull();
  expect(() => session?.assertCurrent()).toThrow('host_unavailable');
  records = [original];
  now = 2000;
  expect(() => session?.assertCurrent()).toThrow('host_unavailable');
  now = 1000;
  records = [];
  expect(() => session?.assertCurrent()).toThrow('host_unavailable');
});

test('directory authority ends when its precise credential expires or becomes ambiguous', () => {
  const host = { hostId: 'station', incarnation: 'first', tenantId: 'tenant' };
  const replacement = { ...host, incarnation: 'second' };
  const record = { expiresAt: 100, host, tokenHash: 'f'.repeat(64) };
  const authorities = [
    { ...host, grants: [] },
    { ...replacement, grants: [] },
  ] as const;
  expect(eligibleHosts(authorities, [record], 99)).toEqual([authorities[0]]);
  expect(eligibleHosts(authorities, [record], 100)).toEqual([]);
  expect(
    eligibleHosts(authorities, [record, { ...record, host: replacement }], 99)
  ).toEqual([]);
  expect(
    eligibleHosts(authorities, [{ ...record, host: replacement }], 99)
  ).toEqual([authorities[1]]);
});
