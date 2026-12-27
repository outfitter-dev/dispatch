import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError } from '@ontrails/core';

import {
  authorizeAgent,
  createAdminStore,
  registerAgent,
} from '../src/admin/store.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import type { ManagedLaunchClient } from '../src/runtime/managed-launch.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const fixture = (path = ':memory:') => {
  const identity = openIdentityStore(path).unwrap();
  let created = false;
  const workspace = ensureRexWorkspace(
    identity,
    {
      name: 'local',
      server: 'unix:///tmp/rex.sock',
      sessionLabel: 'dispatch',
    },
    {
      create: () => {
        created = true;
        return {
          id: 'session:owned',
          starterBlockId: 'block:starter',
          starterWindowId: 'window:starter',
        };
      },
      instance: () => 'instance-one',
      sessions: () =>
        created ? [{ id: 'session:owned', label: 'dispatch' }] : [],
    }
  ).unwrap();
  const registration = registerAgent(identity, {
    hostId: workspace.hostId,
    nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad650',
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  const request = {
    ...registration,
    confirm: true,
    cwd: '/tmp/disposable',
    expectedGeneration: 0,
    idempotencyKey: 'launch-one',
    operatorReference: 'test:owned-launch',
    workspace,
  };
  let launches = 0;
  const runtime = {
    blockId: 'block:agent',
    cliVersion: '0.170.0',
    processGeneration: 'process-one',
    processPid: 123,
    windowId: 'window:agent',
  };
  const client: ManagedLaunchClient = {
    launch: () => {
      launches += 1;
      return runtime;
    },
    verify: () => true,
  };
  return { client, identity, launches: () => launches, request, runtime };
};

test('persists launch ownership and authorization across a database reopen without relaunching', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-launch-'));
  const path = join(directory, 'identity.db');
  const f = fixture(path);
  try {
    const first = launchManagedAgent(f.identity, f.request, f.client).unwrap();
    expect(first).toMatchObject({
      created: true,
      generation: 1,
      runtime: f.runtime,
    });
    expect(
      f.identity.currentBinding(f.request.canonicalConversationId).unwrap()
    ).toMatchObject({
      authority: 'manage',
      generation: 1,
      launchedCliVersion: '0.170.0',
      rexBlockId: f.runtime.blockId,
    });
    f.identity.close();
    const reopened = openIdentityStore(path).unwrap();
    try {
      expect(
        launchManagedAgent(reopened, f.request, f.client).unwrap()
      ).toEqual({ ...first, created: false });
      expect(f.launches()).toBe(1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('holds an ambiguous launch and reserves its generation before provider I/O', () => {
  const f = fixture();
  try {
    const interrupted: ManagedLaunchClient = {
      ...f.client,
      launch: (_target, recordWindow) => {
        expect(
          launchManagedAgent(
            f.identity,
            { ...f.request, idempotencyKey: 'competitor' },
            f.client
          ).isErr()
        ).toBe(true);
        f.client.launch(
          { ...f.request, generation: 1 },
          recordWindow,
          'competitor'
        );
        recordWindow({
          blockId: f.runtime.blockId,
          windowId: f.runtime.windowId,
        });
        throw new Error('lost provider response');
      },
    };
    expect(launchManagedAgent(f.identity, f.request, interrupted).isErr()).toBe(
      true
    );
    expect(launchManagedAgent(f.identity, f.request, f.client).isErr()).toBe(
      true
    );
    expect(f.launches()).toBe(1);
    const held = f.identity
      .databaseConnection()
      .query<{ receipt: string }, []>(
        'SELECT receipt FROM managed_rex_launches'
      )
      .get();
    expect(JSON.parse(held?.receipt ?? 'null')).toEqual({
      blockId: f.runtime.blockId,
      windowId: f.runtime.windowId,
    });
  } finally {
    f.identity.close();
  }
});

test('retains returned ownership when verification fails and refuses changed replay inputs', () => {
  const f = fixture();
  try {
    expect(
      launchManagedAgent(f.identity, f.request, {
        ...f.client,
        verify: () => false,
      }).isErr()
    ).toBe(true);
    const row = f.identity
      .databaseConnection()
      .query<{ receipt: string }, []>(
        'SELECT receipt FROM managed_rex_launches'
      )
      .get();
    expect(JSON.parse(row?.receipt ?? 'null')).toEqual(f.runtime);
    expect(
      launchManagedAgent(
        f.identity,
        { ...f.request, cwd: '/tmp/changed' },
        f.client
      ).isErr()
    ).toBe(true);
    expect(f.launches()).toBe(1);
  } finally {
    f.identity.close();
  }
});

test('rejects absent authority, stale generations, and a foreign native key before launch', () => {
  const f = fixture();
  try {
    expect(
      launchManagedAgent(
        f.identity,
        { ...f.request, confirm: false },
        f.client
      ).isErr()
    ).toBe(true);
    expect(
      launchManagedAgent(
        f.identity,
        { ...f.request, expectedGeneration: 3 },
        f.client
      ).isErr()
    ).toBe(true);
    expect(
      launchManagedAgent(
        f.identity,
        {
          ...f.request,
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad651',
        },
        f.client
      ).isErr()
    ).toBe(true);
    expect(f.launches()).toBe(0);
  } finally {
    f.identity.close();
  }
});

test('a new idempotency key or generation cannot duplicate an existing managed launch', () => {
  const f = fixture();
  try {
    launchManagedAgent(f.identity, f.request, f.client).unwrap();
    expect(
      launchManagedAgent(
        f.identity,
        {
          ...f.request,
          expectedGeneration: 1,
          idempotencyKey: 'new-generation',
        },
        f.client
      ).isErr()
    ).toBe(true);
    expect(f.launches()).toBe(1);
  } finally {
    f.identity.close();
  }
});

test('fences competing authorization and direct bindings until the launch is audited and ready', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-launch-fence-'));
  const path = join(directory, 'identity.db');
  const f = fixture(path);
  const competing = openIdentityStore(path).unwrap();
  try {
    const client: ManagedLaunchClient = {
      ...f.client,
      launch: (target, recordWindow, idempotencyKey) => {
        const authorization = authorizeAgent(competing, {
          ...f.request,
          operatorReference: 'test:competing-authorization',
          processPid: 999,
          rexBlockId: 'block:competing',
        });
        expect(authorization.isErr()).toBe(true);
        if (authorization.isErr()) {
          expect(authorization.error).toBeInstanceOf(ConflictError);
        }
        const binding = competing.bindRuntime({
          authority: 'observe',
          conversationId: f.request.canonicalConversationId,
          expectedGeneration: 0,
          hostId: f.request.hostId,
          nativeConversationId: f.request.nativeSessionId,
          processPid: 999,
          profileKey: f.request.profileKey,
          provider: f.request.provider,
        });
        expect(binding.isErr()).toBe(true);
        if (binding.isErr()) {
          expect(binding.error).toBeInstanceOf(ConflictError);
        }
        expect(
          competing.currentBinding(f.request.canonicalConversationId).unwrap()
        ).toBeNull();
        return f.client.launch(target, recordWindow, idempotencyKey);
      },
    };
    expect(
      launchManagedAgent(f.identity, f.request, client).unwrap().generation
    ).toBe(1);
    const audits = createAdminStore(competing)
      .unwrap()
      .listAuthorizationEvidence(f.request.canonicalConversationId)
      .unwrap();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      binding: { generation: 1, rexBlockId: f.runtime.blockId },
      operatorReference: f.request.operatorReference,
    });
    expect(
      authorizeAgent(competing, {
        ...f.request,
        expectedGeneration: 1,
        operatorReference: 'test:post-ready-authorization',
        processPid: 456,
        rexBlockId: 'block:renewed',
      }).unwrap().binding.generation
    ).toBe(2);
  } finally {
    competing.close();
    f.identity.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test('refuses a fresh launch of an archived agent before provider I/O', () => {
  const f = fixture();
  try {
    f.identity
      .archiveConversation({
        conversationId: f.request.canonicalConversationId,
      })
      .unwrap();
    expect(launchManagedAgent(f.identity, f.request, f.client).isErr()).toBe(
      true
    );
    expect(f.launches()).toBe(0);
    f.identity
      .unarchiveConversation(f.request.canonicalConversationId)
      .unwrap();
    expect(launchManagedAgent(f.identity, f.request, f.client).isOk()).toBe(
      true
    );
  } finally {
    f.identity.close();
  }
});
