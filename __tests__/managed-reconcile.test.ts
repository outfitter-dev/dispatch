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

const fixture = (path = ':memory:', start = true) => {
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
  if (start) {
    launchManagedAgent(identity, request, {
      launch: () => runtime,
      verify: () => true,
    }).unwrap();
  }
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
    reconcileManagedLaunches(identity, workspace.hostId, {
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
      reconcileManagedLaunches(f.identity, f.request.hostId, {
        inspect: () => {
          throw new Error('closed launch must not be inspected');
        },
      }).unwrap()
    ).toEqual([]);
  } finally {
    f.identity.close();
  }
});

test.each(['process', 'window'])(
  'a recorded CLI version does not hide the lifecycle of a %s receipt',
  (kind) => {
    const f = fixture();
    try {
      const { blockId, windowId } = f.runtime;
      const receipt = kind === 'process' ? f.runtime : { blockId, windowId };
      f.identity
        .databaseConnection()
        .run('UPDATE managed_rex_launches SET receipt = ?', [
          JSON.stringify({ ...receipt, cliVersion: '0.170.0' }),
        ]);
      if (kind === 'process') {
        expect(f.reconcile()).toMatchObject({ state: 'running' });
      }
      expect(f.reconcile({ ...f.snapshot, blocks: [] })).toMatchObject({
        lifecycleClosed: true,
        state: 'missing',
      });
      expect(f.state()).toBe('closed');
    } finally {
      f.identity.close();
    }
  }
);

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

test('closing the whole session closes its launches but not a block moved elsewhere', () => {
  const f = fixture();
  try {
    const review = { label: 'radio-test-review', sessionId: 'session:review' };
    expect(
      f.reconcile({
        ...f.snapshot,
        blocks: [{ ...f.block, sessionId: review.sessionId }],
        sessions: [review],
      })
    ).toMatchObject({ lifecycleClosed: false, state: 'running' });
    // A renamed session is still there, so its contents prove nothing.
    expect(
      f.reconcile({
        ...f.snapshot,
        blocks: [],
        sessions: [{ label: 'renamed', sessionId: 'session:owned' }],
      })
    ).toMatchObject({ lifecycleClosed: false });
    expect(
      f.reconcile({ ...f.snapshot, blocks: [], sessions: [] })
    ).toMatchObject({
      exitVerified: false,
      lifecycleClosed: true,
      state: 'missing',
    });
    expect(f.state()).toBe('closed');
  } finally {
    f.identity.close();
  }
});

test('a launch replays after the workspace gains its first window', () => {
  const f = fixture();
  try {
    const replay = (workspace: typeof f.request.workspace) =>
      launchManagedAgent(
        f.identity,
        { ...f.request, workspace },
        {
          launch: () => {
            throw new Error('must not relaunch');
          },
          verify: () => true,
        }
      );
    const { workspace } = f.request;
    expect(
      replay({
        ...workspace,
        starterBlockId: 'block:tab',
        starterWindowId: 'window:tab',
      }).isOk()
    ).toBe(true);
    expect(replay({ ...workspace, sessionId: 'session:other' }).isErr()).toBe(
      true
    );
  } finally {
    f.identity.close();
  }
});

test('window transfer to another session preserves running binding until real exit or cross-session absence', () => {
  const f = fixture();
  try {
    const binding = f.identity
      .currentBinding(f.request.canonicalConversationId)
      .unwrap();
    const transferred: ManagedRexSnapshot = {
      ...f.snapshot,
      blocks: [
        {
          ...f.block,
          sessionId: 'session:review',
        },
      ],
      sessions: [
        ...f.snapshot.sessions,
        { label: 'radio-test-review', sessionId: 'session:review' },
      ],
    };
    expect(f.reconcile(transferred)).toMatchObject({
      exitCode: null,
      exitVerified: false,
      lifecycleClosed: false,
      state: 'running',
    });
    expect(f.state()).toBe('ready');
    expect(
      f.identity.currentBinding(f.request.canonicalConversationId).unwrap()
    ).toEqual(binding);

    expect(f.reconcile({ ...transferred, blocks: [] })).toMatchObject({
      exitCode: null,
      exitVerified: false,
      lifecycleClosed: true,
      state: 'missing',
    });
    expect(f.state()).toBe('closed');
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
      reconcileManagedLaunches(f.identity, f.request.hostId, {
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
    database.run('UPDATE managed_rex_launches SET receipt = ?', [
      JSON.stringify({ ...f.runtime, processPid: 'malformed' }),
    ]);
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
        hostId: f.request.hostId,
        nativeConversationId: 'native-sender',
        profileKey: 'default',
        provider: 'codex',
      })
      .unwrap().conversation;
    const pending = new InboxStore(f.identity)
      .send({
        activation: 'request_delivery',
        body: 'Preserve this pending message after the terminal closes.',
        hostId: f.request.hostId,
        idempotencyKey: 'pending-across-reopen',
        recipientReference: f.request.canonicalConversationId,
        senderActorId: sender.id,
      })
      .unwrap();
    f.reconcile({ ...f.snapshot, blocks: [] });
    f.identity.close();
    const reopened = openIdentityStore(path).unwrap();
    try {
      const closures = recentManagedClosures(reopened, f.request.hostId);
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
    const result = reconcileManagedLaunches(f.identity, f.request.hostId, {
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

test('window-only launch receipts close after exact complete absence and permit a fresh unused generation', () => {
  const f = fixture(':memory:', false);
  try {
    expect(
      launchManagedAgent(f.identity, f.request, {
        launch: (_target, recordWindow) => {
          recordWindow({
            blockId: f.runtime.blockId,
            windowId: f.runtime.windowId,
          });
          throw new Error('process exited before identity verification');
        },
        verify: () => false,
      }).isErr()
    ).toBe(true);
    expect(
      f.reconcile({ ...f.snapshot, blocks: [], complete: false })?.state
    ).toBe('unknown');
    expect(f.reconcile()?.state).toBe('unknown');
    expect(f.state()).toBe('pending');
    expect(f.reconcile({ ...f.snapshot, blocks: [] })).toMatchObject({
      exitVerified: false,
      lifecycleClosed: true,
      state: 'missing',
    });
    expect(
      f.identity.currentBinding(f.request.canonicalConversationId).unwrap()
    ).toBeNull();
    const retry = launchManagedAgent(
      f.identity,
      { ...f.request, idempotencyKey: 'fresh-key' },
      {
        launch: () => f.runtime,
        verify: () => true,
      }
    ).unwrap();
    expect(retry.generation).toBe(1);
    expect(recentManagedClosures(f.identity, f.request.hostId)).toHaveLength(1);
    expect(
      launchManagedAgent(f.identity, f.request, {
        launch: () => {
          throw new Error('old key must never relaunch');
        },
        verify: () => true,
      }).isErr()
    ).toBe(true);
  } finally {
    f.identity.close();
  }
});

test('receipt-less reconciliation cannot block a definite pre-create refusal and qualifying retry', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-reconcile-skip-'));
  const path = join(directory, 'identity.db');
  const f = fixture(path, false);
  const competing = openIdentityStore(path).unwrap();
  try {
    const skipped = launchManagedAgent(f.identity, f.request, {
      launch: () => {
        expect(
          reconcileManagedLaunches(competing, f.request.hostId, {
            inspect: () => {
              throw new Error('there is no resource receipt');
            },
          }).unwrap()[0]?.state
        ).toBe('unknown');
        return null;
      },
      verify: () => false,
    });
    expect(skipped.isErr()).toBe(true);
    expect(f.state()).toBeUndefined();
    expect(
      f.identity
        .databaseConnection()
        .query('SELECT 1 FROM managed_rex_reconciliations')
        .get()
    ).toBeNull();
    expect(
      launchManagedAgent(f.identity, f.request, {
        launch: () => f.runtime,
        verify: () => true,
      }).unwrap().generation
    ).toBe(1);
  } finally {
    competing.close();
    f.identity.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test('closing a full pending receipt fences late finalization and leaves its generation available', () => {
  const f = fixture(':memory:', false);
  try {
    const expired = launchManagedAgent(f.identity, f.request, {
      launch: () => f.runtime,
      verify: () => {
        expect(f.reconcile({ ...f.snapshot, blocks: [] })).toMatchObject({
          lifecycleClosed: true,
          state: 'missing',
        });
        return true;
      },
    });
    expect(expired.isErr()).toBe(true);
    expect(
      f.identity.currentBinding(f.request.canonicalConversationId).unwrap()
    ).toBeNull();
    expect(f.state()).toBe('closed');

    const retry = launchManagedAgent(
      f.identity,
      { ...f.request, idempotencyKey: 'after-late-finalization' },
      { launch: () => f.runtime, verify: () => true }
    ).unwrap();
    expect(retry.generation).toBe(1);
  } finally {
    f.identity.close();
  }
});

test('upgrades released launch uniqueness losslessly while retaining closure evidence', () => {
  const f = fixture();
  try {
    const database = f.identity.databaseConnection();
    // Reproduce the released DIS-125 schema, including its table-level unique constraint.
    database.run(`CREATE TABLE legacy_launches (
      host_id TEXT NOT NULL REFERENCES hosts(id), idempotency_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id), generation INTEGER NOT NULL CHECK(generation > 0),
      intent TEXT NOT NULL, receipt TEXT, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'ready', 'closed')),
      PRIMARY KEY(host_id, idempotency_key), UNIQUE(conversation_id, generation),
      CHECK(state <> 'ready' OR receipt IS NOT NULL)
    ) STRICT;
    INSERT INTO legacy_launches SELECT * FROM managed_rex_launches;
    DROP TABLE managed_rex_launches;
    ALTER TABLE legacy_launches RENAME TO managed_rex_launches;
    CREATE UNIQUE INDEX managed_rex_launches_active_conversation ON managed_rex_launches(conversation_id) WHERE state <> 'closed';
    CREATE TABLE managed_rex_reconciliations (
      host_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, evidence TEXT NOT NULL,
      PRIMARY KEY(host_id, idempotency_key),
      FOREIGN KEY(host_id, idempotency_key) REFERENCES managed_rex_launches(host_id, idempotency_key)
    ) STRICT;`);
    database.run(`INSERT INTO managed_rex_reconciliations VALUES (?, ?, ?)`, [
      f.request.hostId,
      f.request.idempotencyKey,
      'preserved evidence',
    ]);
    const before = database.query('SELECT * FROM managed_rex_launches').all();
    expect(
      launchManagedAgent(f.identity, f.request, {
        launch: () => {
          throw new Error('replay');
        },
        verify: () => true,
      }).isOk()
    ).toBe(true);
    expect(database.query('SELECT * FROM managed_rex_launches').all()).toEqual(
      before
    );
    expect(
      database
        .query<{ evidence: string }, []>(
          'SELECT evidence FROM managed_rex_reconciliations'
        )
        .get()?.evidence
    ).toBe('preserved evidence');
    expect(database.query('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(
      database.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()
        ?.foreign_keys
    ).toBe(1);
    expect(f.reconcile({ ...f.snapshot, blocks: [] })?.state).toBe('missing');
    expect(
      launchManagedAgent(
        f.identity,
        { ...f.request, expectedGeneration: 1, idempotencyKey: 'next' },
        {
          launch: () => ({ ...f.runtime, blockId: 'block:next' }),
          verify: () => true,
        }
      ).isOk()
    ).toBe(true);
    expect(
      database
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE name = 'managed_rex_launches'"
        )
        .get()?.sql
    ).not.toMatch(/UNIQUE\s*\(conversation_id, generation\)/i);
  } finally {
    f.identity.close();
  }
});
