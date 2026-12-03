import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerAgent } from '../src/admin/store.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import {
  recentManagedClosures,
  reconcileManagedLaunches,
} from '../src/runtime/managed-reconcile.js';
import type {
  ManagedRexBlock,
  ManagedRexSnapshot,
} from '../src/runtime/managed-reconcile.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';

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
    nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad650',
    profileKey: 'default',
    provider: 'codex',
    stationId: workspace.stationId,
  }).unwrap();
  const runtime = {
    blockId: 'block:agent',
    processGeneration: 'process-one',
    processPid: 123,
    windowId: 'window:agent',
  };
  const request = {
    ...registration,
    confirm: true,
    cwd: '/tmp/disposable',
    expectedGeneration: 0,
    idempotencyKey: 'launch-one',
    operatorReference: 'test:reconcile',
    workspace,
  };
  launchManagedAgent(identity, request, {
    launch: () => runtime,
    verify: () => true,
  }).unwrap();
  const block: ManagedRexBlock = {
    blockId: runtime.blockId,
    process: {
      generation: runtime.processGeneration,
      lastExit: null,
      pid: runtime.processPid,
    },
    sessionId: workspace.sessionId,
    windowId: runtime.windowId,
  };
  const snapshot: ManagedRexSnapshot = {
    blocks: [block],
    complete: true,
    instanceId: workspace.instanceId,
    server: workspace.server,
    sessions: [
      { label: workspace.sessionLabel, sessionId: workspace.sessionId },
    ],
  };
  const state = () =>
    identity
      .databaseConnection()
      .query<{ state: string }, []>('SELECT state FROM managed_rex_launches')
      .get()?.state;
  const reconcile = (value = snapshot) =>
    reconcileManagedLaunches(identity, workspace.stationId, {
      inspect: () => value,
    }).unwrap()[0];
  return { block, identity, reconcile, request, runtime, snapshot, state };
};

test('reconciles only exact runtime evidence and preserves durable identity', () => {
  const f = fixture();
  try {
    const binding = f.identity
      .currentBinding(f.request.canonicalConversationId)
      .unwrap();
    expect(f.reconcile()).toMatchObject({
      exitVerified: false,
      lifecycleClosed: false,
      state: 'running',
    });
    const exited = {
      ...f.snapshot,
      blocks: [
        {
          ...f.block,
          process: {
            generation: 'process-one',
            lastExit: { exitCode: 7 },
            pid: null,
          },
        },
      ],
    };
    expect(f.reconcile(exited)).toMatchObject({
      exitCode: 7,
      exitVerified: true,
      lifecycleClosed: true,
      state: 'exited',
    });
    expect(f.state()).toBe('closed');
    expect(
      f.identity.currentBinding(f.request.canonicalConversationId).unwrap()
    ).toEqual(binding);
    expect(
      f.identity.getConversation(f.request.canonicalConversationId).isOk()
    ).toBe(true);
    expect(
      reconcileManagedLaunches(f.identity, f.request.stationId, {
        inspect: () => {
          throw new Error('closed launch must not be inspected');
        },
      }).unwrap()
    ).toEqual([]);
  } finally {
    f.identity.close();
  }
});

test('verified complete absence closes the lifecycle with an unverified exit', () => {
  const f = fixture();
  try {
    expect(f.reconcile({ ...f.snapshot, blocks: [] })).toMatchObject({
      exitCode: null,
      exitVerified: false,
      lifecycleClosed: true,
      state: 'missing',
    });
    expect(f.state()).toBe('closed');
    expect(
      launchManagedAgent(f.identity, f.request, {
        launch: () => {
          throw new Error('must not relaunch');
        },
        verify: () => true,
      }).isErr()
    ).toBe(true);
  } finally {
    f.identity.close();
  }
});

test('moved blocks, replaced instances, and changed process generations remain held', () => {
  const f = fixture();
  try {
    expect(
      f.reconcile({
        ...f.snapshot,
        blocks: [{ ...f.block, windowId: 'window:manual' }],
      })?.state
    ).toBe('stale');
    expect(
      f.reconcile({ ...f.snapshot, blocks: [], instanceId: 'instance-two' })
        ?.state
    ).toBe('stale');
    expect(
      f.reconcile({
        ...f.snapshot,
        blocks: [
          {
            ...f.block,
            process: { generation: 'replacement', lastExit: null, pid: 123 },
          },
        ],
      })?.state
    ).toBe('stale');
    expect(f.state()).toBe('ready');
  } finally {
    f.identity.close();
  }
});

test('partial inventory, missing process evidence, and inspection errors remain unknown', () => {
  const f = fixture();
  try {
    expect(
      f.reconcile({ ...f.snapshot, blocks: [], complete: false })?.state
    ).toBe('unknown');
    expect(
      f.reconcile({
        ...f.snapshot,
        blocks: [{ ...f.block, process: undefined }],
      })?.state
    ).toBe('unknown');
    expect(
      reconcileManagedLaunches(f.identity, f.request.stationId, {
        inspect: () => {
          throw new Error('offline');
        },
      }).unwrap()[0]?.state
    ).toBe('unknown');
    expect(f.state()).toBe('ready');
  } finally {
    f.identity.close();
  }
});

test('pending or malformed receipts cannot establish closure', () => {
  const f = fixture();
  try {
    const database = f.identity.databaseConnection();
    database.run(
      "UPDATE managed_rex_launches SET state = 'pending', receipt = NULL"
    );
    expect(f.reconcile({ ...f.snapshot, blocks: [] })?.state).toBe('unknown');
    database.run('UPDATE managed_rex_launches SET receipt = ?', ['{}']);
    expect(f.reconcile({ ...f.snapshot, blocks: [] })?.state).toBe('unknown');
    expect(f.state()).toBe('pending');
  } finally {
    f.identity.close();
  }
});

test('reconciliation closure and its unverified outcome survive database reopen', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-reconcile-'));
  const path = join(directory, 'identity.db');
  const f = fixture(path);
  try {
    const sender = f.identity
      .registerConversation({
        nativeConversationId: 'native-sender',
        profileKey: 'default',
        provider: 'codex',
        stationId: f.request.stationId,
      })
      .unwrap().conversation;
    const pending = new InboxStore(f.identity)
      .send({
        activation: 'request_delivery',
        body: 'Preserve this pending message after the terminal closes.',
        idempotencyKey: 'pending-across-reopen',
        recipientReference: f.request.canonicalConversationId,
        senderActorId: sender.id,
        stationId: f.request.stationId,
      })
      .unwrap();
    f.reconcile({ ...f.snapshot, blocks: [] });
    f.identity.close();
    const reopened = openIdentityStore(path).unwrap();
    try {
      const closures = recentManagedClosures(reopened, f.request.stationId);
      expect(closures).toHaveLength(1);
      expect(closures[0]).toMatchObject({
        exitVerified: false,
        lifecycleClosed: true,
        state: 'missing',
      });
      expect(
        reopened.getConversation(f.request.canonicalConversationId).isOk()
      ).toBe(true);
      const inbox = new InboxStore(reopened);
      expect(inbox.getMessage(pending.id).unwrap()).toEqual(pending);
      expect(
        inbox.listInbox(f.request.canonicalConversationId).unwrap()
      ).toContainEqual(pending);
      expect(inbox.listFacts(pending.id).unwrap()).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('a launch changed during inspection cannot be closed by an older observation', () => {
  const f = fixture();
  try {
    const result = reconcileManagedLaunches(f.identity, f.request.stationId, {
      inspect: () => {
        f.identity
          .databaseConnection()
          .run('UPDATE managed_rex_launches SET receipt = ?', [
            JSON.stringify({ ...f.runtime, blockId: 'block:replacement' }),
          ]);
        return { ...f.snapshot, blocks: [] };
      },
    });
    expect(result.isErr()).toBe(true);
    expect(f.state()).toBe('ready');
  } finally {
    f.identity.close();
  }
});
