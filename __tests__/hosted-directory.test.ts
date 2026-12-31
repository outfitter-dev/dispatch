import { describe, expect, test } from 'bun:test';
import {
  acceptDirectorySnapshot,
  readDirectoryRecipients,
  readDirectoryRows,
  resolveDirectoryTarget,
  resolveDedicatedDirectorySession,
} from '../src/hosted/directory.js';

const scope = { actorId: 'actor', grantId: 'grant', tenantId: 'tenant' };
const authority = {
  grants: [{ actorId: 'actor', grantId: 'grant' }],
  hostId: 'studio',
  incarnation: 'boot-1',
  tenantId: 'tenant',
};
const snapshot = (sequence = 1) => ({
  entries: [
    {
      ...scope,
      bindingGeneration: 1,
      contractHash: 'b'.repeat(64),
      id: 'conversation',
      label: 'Selected worker',
      routeFingerprint: 'a'.repeat(64),
      state: 'active' as const,
    },
  ],
  generatedAt: 1000,
  hostId: 'studio',
  incarnation: 'boot-1',
  sequence,
  tenantId: scope.tenantId,
});

describe('hosted station directory', () => {
  test('address list keeps only fresh, active, unambiguous targets of the current grant', () => {
    const [entry] = snapshot().entries;
    const publication = acceptDirectorySnapshot(
      null,
      {
        ...snapshot(),
        entries: [
          entry,
          { ...entry, id: 'relink', state: 'relink_required' },
          { ...entry, id: 'ambiguous' },
        ],
      },
      authority,
      1000
    );
    const second = { ...authority, hostId: 'second' };
    const overlap = acceptDirectorySnapshot(
      null,
      {
        ...snapshot(),
        entries: [{ ...entry, id: 'ambiguous' }],
        hostId: 'second',
      },
      second,
      1000
    );
    const recipients = (at: number, actorId = 'actor') =>
      readDirectoryRecipients(
        [publication, overlap],
        [authority, second],
        { ...scope, actorId },
        at,
        5000
      );
    expect(recipients(1500)).toEqual([
      {
        ...scope,
        id: 'conversation',
        label: 'Selected worker',
        state: 'unknown',
      },
    ]);
    expect(recipients(1500, 'other')).toEqual([]);
    expect(recipients(6000)).toEqual([]);
  });
  test('full snapshots preserve receipt age on replay and remove absent targets', () => {
    const first = acceptDirectorySnapshot(null, snapshot(), authority, 1000);
    const replay = acceptDirectorySnapshot(first, snapshot(), authority, 9000);
    expect(replay.receivedAt).toBe(1000);
    const delayed = acceptDirectorySnapshot(
      first,
      snapshot(2),
      authority,
      7000
    );
    expect(
      readDirectoryRows([delayed], [authority], scope, 7000, 5000)[0]?.state
    ).toBe('offline');
    expect(readDirectoryRows([replay], [authority], scope, 2000, 5000)).toEqual(
      [
        {
          ...scope,
          id: 'conversation',
          label: 'Selected worker',
          state: 'unknown',
        },
      ]
    );
    expect(
      readDirectoryRows([replay], [authority], scope, 7000, 5000)[0]?.state
    ).toBe('offline');
    expect(() =>
      resolveDirectoryTarget(
        [replay],
        [authority],
        scope,
        'conversation',
        7000,
        5000
      )
    ).toThrow('directory_target_unavailable');
    const removed = acceptDirectorySnapshot(
      first,
      { ...snapshot(2), entries: [] },
      authority,
      2000
    );
    expect(
      readDirectoryRows([removed], [authority], scope, 2000, 5000)
    ).toEqual([]);
    expect(() =>
      acceptDirectorySnapshot(removed, snapshot(), authority, 3000)
    ).toThrow('directory_snapshot_stale');
    expect(() =>
      acceptDirectorySnapshot(
        first,
        { ...snapshot(), entries: [] },
        authority,
        2000
      )
    ).toThrow('directory_snapshot_conflict');
  });

  test('current station and grant enrollment fence publication and private target access', () => {
    const first = acceptDirectorySnapshot(null, snapshot(), authority, 1000);
    expect(() =>
      acceptDirectorySnapshot(
        null,
        { ...snapshot(), incarnation: 'other' },
        authority,
        1000
      )
    ).toThrow('directory_station_unavailable');
    expect(() =>
      acceptDirectorySnapshot(
        null,
        {
          ...snapshot(),
          entries: [{ ...snapshot().entries[0], grantId: 'sibling' }],
        },
        authority,
        1000
      )
    ).toThrow('directory_grant_unavailable');
    expect(
      readDirectoryRows(
        [first],
        [{ ...authority, grants: [] }],
        scope,
        1000,
        5000
      )
    ).toEqual([]);
    expect(
      readDirectoryRows(
        [first],
        [authority],
        { ...scope, actorId: 'sibling' },
        1000,
        5000
      )
    ).toEqual([]);
    expect(
      readDirectoryRows(
        [first],
        [{ ...authority, incarnation: 'boot-2' }],
        scope,
        1000,
        5000
      )
    ).toEqual([]);
    const target = resolveDirectoryTarget(
      [first],
      [authority],
      scope,
      'conversation',
      1000,
      5000
    );
    expect(target).toMatchObject({
      bindingGeneration: 1,
      hostId: 'studio',
      hostIncarnation: 'boot-1',
      id: 'conversation',
      state: 'active',
    });
    expect(target).not.toHaveProperty('nativeSessionId');
    const held = acceptDirectorySnapshot(
      first,
      {
        ...snapshot(2),
        entries: [{ ...snapshot().entries[0], state: 'relink_required' }],
      },
      authority,
      2000
    );
    expect(() =>
      resolveDirectoryTarget(
        [held],
        [authority],
        scope,
        'conversation',
        2000,
        5000
      )
    ).toThrow('directory_target_unavailable');
  });
});

test('dedicated mailbox fallback requires explicit current exclusivity evidence', () => {
  const first = acceptDirectorySnapshot(null, snapshot(), authority, 1000);
  expect(
    resolveDedicatedDirectorySession([first], [authority], scope, 1000, 5000)
  ).toBeNull();
  const dedicated = {
    ...authority,
    dedicatedSessions: [
      {
        actorId: 'actor',
        conversationId: 'conversation',
        grantId: 'grant',
        operatorReference: 'dedicated-client-grant',
      },
    ],
  };
  expect(
    resolveDedicatedDirectorySession([first], [dedicated], scope, 1000, 5000)
  ).toEqual({
    bindingGeneration: 1,
    conversationId: 'conversation',
    hostId: 'studio',
    hostIncarnation: 'boot-1',
    routeFingerprint: 'a'.repeat(64),
  });
  expect(
    resolveDedicatedDirectorySession([first], [dedicated], scope, 7000, 5000)
  ).toBeNull();
  expect(
    resolveDedicatedDirectorySession(
      [first],
      [{ ...dedicated, grants: [] }],
      scope,
      1000,
      5000
    )
  ).toBeNull();
});

test('dedicated mailbox evidence cannot migrate to a different station', () => {
  const dedicated = {
    ...authority,
    dedicatedSessions: [
      {
        actorId: 'actor',
        conversationId: 'conversation',
        grantId: 'grant',
        operatorReference: 'dedicated-client-grant',
      },
    ],
  };
  const other = { ...authority, hostId: 'other-host' };
  const publication = acceptDirectorySnapshot(
    null,
    { ...snapshot(), hostId: 'other-host' },
    other,
    1000
  );
  expect(
    resolveDedicatedDirectorySession(
      [publication],
      [dedicated, other],
      scope,
      1000,
      5000
    )
  ).toBeNull();
});

test('latest complete snapshot supersedes retained earlier publications', () => {
  const first = acceptDirectorySnapshot(null, snapshot(), authority, 1000);
  const removed = acceptDirectorySnapshot(
    first,
    { ...snapshot(2), entries: [] },
    authority,
    2000
  );
  expect(
    readDirectoryRows([first, removed], [authority], scope, 2000, 5000)
  ).toEqual([]);
  expect(() =>
    resolveDirectoryTarget(
      [first, removed],
      [authority],
      scope,
      'conversation',
      2000,
      5000
    )
  ).toThrow('directory_target_unavailable');
});

test('one station keeps independent tenant snapshot streams including empty snapshots', () => {
  const tenantA = { ...snapshot(), tenantId: 'tenant' };
  const otherScope = { ...scope, tenantId: 'other-tenant' };
  const otherAuthority = { ...authority, tenantId: 'other-tenant' };
  const tenantB = {
    ...snapshot(2),
    entries: [{ ...snapshot().entries[0], tenantId: 'other-tenant' }],
    tenantId: 'other-tenant',
  };
  const first = acceptDirectorySnapshot(null, tenantA, authority, 1000);
  const second = acceptDirectorySnapshot(null, tenantB, otherAuthority, 1000);
  expect(
    readDirectoryRows(
      [first, second],
      [otherAuthority, authority],
      scope,
      1000,
      5000
    )
  ).toHaveLength(1);
  expect(
    readDirectoryRows(
      [first, second],
      [authority, otherAuthority],
      otherScope,
      1000,
      5000
    )
  ).toHaveLength(1);
  const removed = acceptDirectorySnapshot(
    first,
    { ...tenantA, entries: [], sequence: 3 },
    authority,
    2000
  );
  expect(
    readDirectoryRows(
      [first, second, removed],
      [authority, otherAuthority],
      scope,
      2000,
      5000
    )
  ).toEqual([]);
  expect(
    readDirectoryRows(
      [first, second, removed],
      [authority, otherAuthority],
      otherScope,
      2000,
      5000
    )
  ).toHaveLength(1);
  expect(() =>
    acceptDirectorySnapshot(null, tenantA, otherAuthority, 1000)
  ).toThrow('directory_station_unavailable');
});
