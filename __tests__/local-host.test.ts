import { describe, expect, test } from 'bun:test';

import { openIdentityStore } from '../src/store/identity/store.js';

const LOCAL = 'ho_00000000000000000000000001';
const LAPTOP = 'ho_00000000000000000000000002';

const twoHosts = () => {
  const identity = openIdentityStore(':memory:').unwrap();
  identity.ensureHost({ id: LOCAL, name: 'Studio' }).unwrap();
  identity.ensureHost({ id: LAPTOP, name: 'Laptop' }).unwrap();
  return identity;
};

describe('local host resolution', () => {
  test('prefers the host id, then the legacy station id, then a name', () => {
    const identity = twoHosts();
    expect(identity.localHostId({})).toBeNull();
    expect(identity.localHostId({ DISPATCH_STATION_ID: LOCAL })).toBe(LOCAL);
    expect(
      identity.localHostId({
        DISPATCH_HOST_ID: LAPTOP,
        DISPATCH_STATION_ID: LOCAL,
      })
    ).toBe(LAPTOP);
    expect(identity.localHostId({ DISPATCH_HOST_NAME: 'studio' })).toBe(LOCAL);
    expect(identity.localHostId({ DISPATCH_HOST_ID: 'ho_unknown' })).toBeNull();
    identity.close();
  });

  test('falls back to the only registered host', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    identity.ensureHost({ id: LOCAL, name: 'Studio' }).unwrap();
    expect(identity.localHostId({})).toBe(LOCAL);
    identity.close();
  });
});
