import { describe, expect, test } from 'bun:test';

import { executeTrail, validateInput } from '@ontrails/core';

import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { hostEnsure } from '../src/trails/host-admin.js';

describe('host admin trail', () => {
  test('declares an idempotent CLI-only public write contract', () => {
    expect(hostEnsure.id).toBe('host.ensure');
    expect(hostEnsure.intent).toBe('write');
    expect(hostEnsure.idempotent).toBe(true);
    expect(hostEnsure.meta).toEqual({ intendedSurface: 'cli-only' });
    expect(hostEnsure.permit).toBe('public');
    expect(hostEnsure.resources).toEqual([identityStoreResource]);
  });

  test('defaults to local and returns the same canonical host', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const resources = { [identityStoreResource.id]: identity };

    const first = await executeTrail(hostEnsure, {}, { resources });
    const repeated = await executeTrail(hostEnsure, {}, { resources });

    expect(first.isOk()).toBe(true);
    expect(repeated.isOk()).toBe(true);
    if (first.isOk() && repeated.isOk()) {
      const firstHost = hostEnsure.output?.parse(first.value);
      const repeatedHost = hostEnsure.output?.parse(repeated.value);
      expect(firstHost?.name).toBe('local');
      expect(repeatedHost).toEqual(firstHost);
    }
    identity.close();
  });

  test('enforces the domain name bounds at the authored boundary', () => {
    expect(validateInput(hostEnsure.input, { name: '' }).isErr()).toBe(true);
    expect(
      validateInput(hostEnsure.input, { name: 'a'.repeat(81) }).isErr()
    ).toBe(true);
    expect(
      validateInput(hostEnsure.input, { name: 'a'.repeat(80) }).isOk()
    ).toBe(true);
    expect(hostEnsure.input.shape.name.description).toContain('1-80');
  });
});
