import { describe, expect, test } from 'bun:test';

import { executeTrail, validateInput } from '@ontrails/core';

import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { stationEnsure } from '../src/trails/station-admin.js';

describe('station admin trail', () => {
  test('declares an idempotent CLI-only public write contract', () => {
    expect(stationEnsure.id).toBe('station.ensure');
    expect(stationEnsure.intent).toBe('write');
    expect(stationEnsure.idempotent).toBe(true);
    expect(stationEnsure.meta).toEqual({ intendedSurface: 'cli-only' });
    expect(stationEnsure.permit).toBe('public');
    expect(stationEnsure.resources).toEqual([identityStoreResource]);
  });

  test('defaults to local and returns the same canonical station', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const resources = { [identityStoreResource.id]: identity };

    const first = await executeTrail(stationEnsure, {}, { resources });
    const repeated = await executeTrail(stationEnsure, {}, { resources });

    expect(first.isOk()).toBe(true);
    expect(repeated.isOk()).toBe(true);
    if (first.isOk() && repeated.isOk()) {
      const firstStation = stationEnsure.output?.parse(first.value);
      const repeatedStation = stationEnsure.output?.parse(repeated.value);
      expect(firstStation?.name).toBe('local');
      expect(repeatedStation).toEqual(firstStation);
    }
    identity.close();
  });

  test('enforces the domain name bounds at the authored boundary', () => {
    expect(validateInput(stationEnsure.input, { name: '' }).isErr()).toBe(true);
    expect(
      validateInput(stationEnsure.input, { name: 'a'.repeat(81) }).isErr()
    ).toBe(true);
    expect(
      validateInput(stationEnsure.input, { name: 'a'.repeat(80) }).isOk()
    ).toBe(true);
    expect(stationEnsure.input.shape.name.description).toContain('1-80');
  });
});
