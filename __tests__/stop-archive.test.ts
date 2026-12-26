import { describe, expect, test } from 'bun:test';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { ProviderArchiveRegistry } from '../src/providers/archive.js';
import type {
  ProviderArchiveOutcome,
  ProviderArchiveRequest,
} from '../src/providers/archive.js';
import {
  executeArmedTeardownIfPending,
  getArmedTeardown,
  stopManagedAgent,
} from '../src/runtime/agent-stop.js';
import type {
  AgentStopClient,
  StopAgentRequest,
} from '../src/runtime/agent-stop.js';
import {
  reconcileProviderArchives,
  unarchiveConversation,
} from '../src/runtime/conversation-archive.js';
import type { ConversationArchiver } from '../src/runtime/conversation-archive.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type { IdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const CODEX_UUID_1 = '018f1f04-95d1-7b31-b90f-fdfb913ad931';
const CODEX_UUID_2 = '018f1f04-95d1-7b31-b90f-fdfb913ad932';
const CODEX_UUID_3 = '018f1f04-95d1-7b31-b90f-fdfb913ad933';

const bindWorker = (
  identity: IdentityStore,
  hostId: string,
  nativeSessionId: string,
  blockId: string
): string => {
  const registered = registerAgent(identity, {
    hostId,
    nativeSessionId,
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  authorizeAgent(identity, {
    canonicalConversationId: registered.canonicalConversationId,
    confirm: true,
    expectedGeneration: 0,
    hostId,
    nativeSessionId,
    operatorReference: 'operator-test',
    profileKey: 'default',
    provider: 'codex',
    rexBlockId: blockId,
    rexInstanceId: 'inst-1',
    rexServer: 'unix:///tmp/rex.sock',
    rexSessionId: 'session:main',
  }).unwrap();
  return registered.canonicalConversationId;
};

/** A Rex stand-in whose block goes away once it is told to exit. */
const exitingClient = (): AgentStopClient & { exited: () => boolean } => {
  let gone = false;
  return {
    exited: () => gone,
    forceCloseBlock: () => {
      gone = true;
      return true;
    },
    inspectTarget: () => ({
      blockId: 'block:w1',
      found: !gone,
      instanceId: 'inst-1',
      processExited: gone,
      processGeneration: 'gen-1',
      processPid: 4242,
      sessionId: 'session:main',
      status: gone ? 'absent' : 'present',
    }),
    sendGracefulExit: () => {
      gone = true;
      return { method: 'send_and_enter', sent: true };
    },
  };
};

/** An archiver whose codex adapter answers with fixed outcomes, in turn. */
const scriptedArchiver = (
  ...outcomes: ProviderArchiveOutcome[]
): ConversationArchiver & { requests: ProviderArchiveRequest[] } => {
  const requests: ProviderArchiveRequest[] = [];
  return {
    env: {},
    registry: new ProviderArchiveRegistry([
      {
        provider: 'codex',
        sync: (request) => {
          requests.push(request);
          return Promise.resolve(
            outcomes.shift() ?? {
              error: 'no scripted outcome',
              status: 'failed',
            }
          );
        },
      },
    ]),
    requests,
  };
};

// Answers by conversation, so a test does not depend on the order in which
// the reconciler visits rows that share an archived_at millisecond.
const archiverByConversation = (
  outcomes: ReadonlyMap<string, ProviderArchiveOutcome>
): ConversationArchiver & { requests: ProviderArchiveRequest[] } => {
  const requests: ProviderArchiveRequest[] = [];
  return {
    env: {},
    registry: new ProviderArchiveRegistry([
      {
        provider: 'codex',
        sync: (request) => {
          requests.push(request);
          return Promise.resolve(
            outcomes.get(request.conversationId) ?? {
              error: 'no scripted outcome',
              status: 'failed',
            }
          );
        },
      },
    ]),
    requests,
  };
};

const stopRequest = (
  hostId: string,
  conversationId: string,
  extra: Partial<StopAgentRequest> = {}
): StopAgentRequest => ({
  archive: true,
  confirm: true,
  conversationId,
  expectedBlockId: 'block:w1',
  expectedInstanceId: 'inst-1',
  expectedProcessGeneration: 'gen-1',
  expectedProcessPid: 4242,
  expectedSessionId: 'session:main',
  force: true,
  gracefulTimeoutMs: 50,
  hostId,
  operatorReference: 'op-stop-archive',
  ...extra,
});

describe('dispatch stop --archive', () => {
  test('stops, tombstones, and archives in Dispatch and the provider', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');
      const archiver = scriptedArchiver({ status: 'synced' });

      const stopped = await stopManagedAgent(
        identity,
        stopRequest(host.id, convId),
        exitingClient(),
        undefined,
        archiver
      );

      const receipt = stopped.unwrap();
      expect(receipt.tombstoned).toBe(true);
      expect(receipt.archived).toBe(true);
      expect(receipt.archiveError).toBeNull();
      expect(receipt.providerArchive?.status).toBe('synced');
      expect(identity.isConversationArchived(convId)).toBe(true);
      expect(archiver.requests).toHaveLength(1);
      expect(archiver.requests[0]?.action).toBe('archive');
    } finally {
      identity.close();
    }
  });

  test('keeps the stop and the Dispatch archive when the provider is pending', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');
      const archiver = scriptedArchiver({
        reason: 'provider is offline',
        status: 'pending',
      });

      const receiptResult = await stopManagedAgent(
        identity,
        stopRequest(host.id, convId),
        exitingClient(),
        undefined,
        archiver
      );
      const receipt = receiptResult.unwrap();

      expect(receipt.tombstoned).toBe(true);
      expect(receipt.archived).toBe(true);
      expect(receipt.providerArchive).toMatchObject({
        error: 'provider is offline',
        status: 'pending',
      });
      expect(
        identity.getConversationArchive(convId).unwrap().providerArchive?.status
      ).toBe('pending');
    } finally {
      identity.close();
    }
  });

  test('reports an archive it could not make without undoing the stop', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');

      const receiptResult = await stopManagedAgent(
        identity,
        stopRequest(host.id, convId),
        exitingClient()
      );
      const receipt = receiptResult.unwrap();

      expect(receipt.tombstoned).toBe(true);
      expect(receipt.archived).toBe(false);
      expect(receipt.archiveError).toBe(
        'Archiving is not available to this stop'
      );
      expect(identity.isConversationArchived(convId)).toBe(false);
    } finally {
      identity.close();
    }
  });

  test('leaves the agent unarchived when archive was not asked for', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');
      const archiver = scriptedArchiver({ status: 'synced' });

      const receiptResult = await stopManagedAgent(
        identity,
        stopRequest(host.id, convId, { archive: false }),
        exitingClient(),
        undefined,
        archiver
      );
      const receipt = receiptResult.unwrap();

      expect(receipt.archived).toBe(false);
      expect(receipt.providerArchive).toBeNull();
      expect(archiver.requests).toHaveLength(0);
      expect(identity.isConversationArchived(convId)).toBe(false);
    } finally {
      identity.close();
    }
  });

  test('reports an existing archive when stopping or arming without --archive', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity, {
      clock: () => '2026-12-19T03:00:00.000Z',
    });
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');
      identity.archiveConversation({ conversationId: convId }).unwrap();
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-19T03:00:00.000Z',
            hook_event_name: 'UserPromptSubmit',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey: {
            hostId: host.id,
            nativeConversationId: CODEX_UUID_1,
            profileKey: 'default',
            provider: 'codex',
          },
        })
        .unwrap();
      const archiver = scriptedArchiver({ status: 'synced' });

      const armedResult = await stopManagedAgent(
        identity,
        stopRequest(host.id, convId, {
          archive: false,
          armAtTurnEnd: true,
          force: false,
        }),
        exitingClient(),
        observations,
        archiver
      );
      const armed = armedResult.unwrap();
      expect(armed.action).toBe('armed');
      expect(armed.archived).toBe(true);
      expect(armed.providerArchive).toBeNull();

      const stoppedResult = await stopManagedAgent(
        identity,
        stopRequest(host.id, convId, { archive: false }),
        exitingClient(),
        observations,
        archiver
      );
      const stopped = stoppedResult.unwrap();
      expect(stopped.tombstoned).toBe(true);
      expect(stopped.archived).toBe(true);
      expect(stopped.providerArchive).toBeNull();
      expect(archiver.requests).toHaveLength(0);
    } finally {
      identity.close();
    }
  });

  test('archives when an armed teardown runs at the end of the turn', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity, {
      clock: () => '2026-12-19T03:00:00.000Z',
    });
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-19T03:00:00.000Z',
            hook_event_name: 'UserPromptSubmit',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey: {
            hostId: host.id,
            nativeConversationId: CODEX_UUID_1,
            profileKey: 'default',
            provider: 'codex',
          },
        })
        .unwrap();
      const client = exitingClient();
      const archiver = scriptedArchiver({ status: 'synced' });

      const armedResult = await stopManagedAgent(
        identity,
        stopRequest(host.id, convId, { armAtTurnEnd: true, force: false }),
        client,
        observations,
        archiver
      );
      const armed = armedResult.unwrap();
      expect(armed.action).toBe('armed');
      expect(armed.archived).toBe(false);
      expect(getArmedTeardown(identity, convId)?.archiveOnStop).toBe(true);
      expect(archiver.requests).toHaveLength(0);

      observations
        .recordNativeObservation({
          envelope: {
            captured_at: '2026-12-19T03:00:01.000Z',
            hook_event_name: 'Stop',
            schema_version: 1,
            session_id: CODEX_UUID_1,
            source: 'codex',
          },
          nativeKey: {
            hostId: host.id,
            nativeConversationId: CODEX_UUID_1,
            profileKey: 'default',
            provider: 'codex',
          },
        })
        .unwrap();
      const executedResult = await executeArmedTeardownIfPending(
        identity,
        convId,
        client,
        observations,
        archiver
      );
      const executed = executedResult.unwrap();

      expect(client.exited()).toBe(true);
      expect(executed?.tombstoned).toBe(true);
      expect(executed?.archived).toBe(true);
      expect(executed?.providerArchive?.status).toBe('synced');
      expect(identity.isConversationArchived(convId)).toBe(true);
    } finally {
      identity.close();
    }
  });

  test('an arm stored before archive_on_stop existed migrates and stays unarchived', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:w1');
      // The table as it was before archive_on_stop was added.
      identity.databaseConnection().run(`
        CREATE TABLE managed_teardown_arms (
          conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
          host_id TEXT NOT NULL REFERENCES hosts(id),
          operator_reference TEXT NOT NULL,
          expected_instance_id TEXT NOT NULL,
          expected_session_id TEXT NOT NULL,
          expected_block_id TEXT NOT NULL,
          expected_process_pid INTEGER NOT NULL CHECK(expected_process_pid > 0),
          expected_process_generation TEXT NOT NULL,
          graceful_timeout_ms INTEGER NOT NULL CHECK(graceful_timeout_ms > 0),
          armed_at TEXT NOT NULL,
          triggered_at TEXT,
          state TEXT NOT NULL CHECK(state IN ('armed', 'executed', 'cancelled'))
        ) STRICT
      `);
      identity.databaseConnection().run(
        `INSERT INTO managed_teardown_arms(
             conversation_id, host_id, operator_reference, expected_instance_id,
             expected_session_id, expected_block_id, expected_process_pid,
             expected_process_generation, graceful_timeout_ms, armed_at,
             triggered_at, state
           ) VALUES (?, ?, 'op', 'inst-1', 'session:main', 'block:w1', 4242,
             'gen-1', 50, '2026-12-19T03:00:00.000Z', NULL, 'armed')`,
        [convId, host.id]
      );
      expect(getArmedTeardown(identity, convId)?.archiveOnStop).toBe(false);
      const archiver = scriptedArchiver({ status: 'synced' });

      const executedResult = await executeArmedTeardownIfPending(
        identity,
        convId,
        exitingClient(),
        undefined,
        archiver
      );
      const executed = executedResult.unwrap();

      expect(executed?.tombstoned).toBe(true);
      expect(executed?.archived).toBe(false);
      expect(archiver.requests).toHaveLength(0);
    } finally {
      identity.close();
    }
  });
});

const archiveWith = (
  identity: IdentityStore,
  conversationId: string,
  outcome: ProviderArchiveOutcome
): void => {
  identity.archiveConversation({ conversationId }).unwrap();
  identity.recordProviderArchiveSync({ conversationId, outcome }).unwrap();
};

describe('provider archive reconciliation', () => {
  test('retries pending and failed archives on the host and skips settled ones', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const other = identity.ensureHost({ name: 'other' }).unwrap();
      const pending = bindWorker(identity, host.id, CODEX_UUID_1, 'block:a');
      const failed = bindWorker(identity, host.id, CODEX_UUID_2, 'block:b');
      const synced = bindWorker(identity, host.id, CODEX_UUID_3, 'block:c');
      const elsewhere = registerAgent(identity, {
        hostId: other.id,
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad934',
        profileKey: 'default',
        provider: 'codex',
      }).unwrap().canonicalConversationId;
      const unsupported = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad935',
        profileKey: 'default',
        provider: 'codex',
      }).unwrap().canonicalConversationId;
      archiveWith(identity, pending, {
        reason: 'offline',
        status: 'pending',
      });
      archiveWith(identity, failed, { error: 'busy', status: 'failed' });
      archiveWith(identity, synced, { status: 'synced' });
      archiveWith(identity, elsewhere, {
        reason: 'offline',
        status: 'pending',
      });
      archiveWith(identity, unsupported, {
        reason: 'remote host',
        status: 'unsupported',
      });
      const archiver = {
        ...archiverByConversation(
          new Map<string, ProviderArchiveOutcome>([
            [pending, { status: 'synced' }],
            [failed, { error: 'still busy', status: 'failed' }],
          ])
        ),
        localHostId: host.id,
      };

      const counts = await reconcileProviderArchives(
        identity,
        archiver,
        host.id
      );

      expect(counts).toEqual({
        checked: 2,
        failed: 1,
        pending: 0,
        skipped: false,
        synced: 1,
        unsupported: 0,
      });
      expect(
        archiver.requests.every((request) => request.localHost === true)
      ).toBe(true);
      expect(
        archiver.requests.map((request) => request.conversationId).toSorted()
      ).toEqual([pending, failed].toSorted());
      expect(
        archiver.requests.every((request) => request.action === 'archive')
      ).toBe(true);
      expect(
        identity.getConversationArchive(pending).unwrap().providerArchive
          ?.status
      ).toBe('synced');
      expect(
        identity.getConversationArchive(elsewhere).unwrap().providerArchive
          ?.status
      ).toBe('pending');

      const again = await reconcileProviderArchives(
        identity,
        { ...scriptedArchiver({ status: 'synced' }), localHostId: host.id },
        host.id
      );
      expect(again).toEqual({
        checked: 1,
        failed: 0,
        pending: 0,
        skipped: false,
        synced: 1,
        unsupported: 0,
      });
    } finally {
      identity.close();
    }
  });

  test('leaves an agent restored during the retry unarchived and restores provider', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:a');
      archiveWith(identity, convId, {
        reason: 'offline',
        status: 'pending',
      });
      const actions: ProviderArchiveRequest['action'][] = [];
      const archiver: ConversationArchiver = {
        env: {},
        registry: new ProviderArchiveRegistry([
          {
            provider: 'codex',
            sync: async (request) => {
              actions.push(request.action);
              if (request.action === 'archive') {
                const restored = await unarchiveConversation(
                  identity,
                  archiver,
                  { conversationId: convId, syncProvider: true }
                );
                expect(restored.unwrap().archive.providerArchive?.status).toBe(
                  'pending'
                );
              }
              return { status: 'synced' };
            },
          },
        ]),
      };

      const counts = await reconcileProviderArchives(
        identity,
        archiver,
        host.id
      );

      expect(counts.checked).toBe(1);
      expect(counts.synced).toBe(0);
      expect(actions).toEqual(['archive', 'unarchive']);
      expect(identity.isConversationArchived(convId)).toBe(false);
      expect(
        identity.getConversationArchive(convId).unwrap().providerArchive
      ).toBeNull();
    } finally {
      identity.close();
    }
  });
  test('does not call the provider for an agent restored after the list was read', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const first = bindWorker(identity, host.id, CODEX_UUID_1, 'block:a');
      const second = bindWorker(identity, host.id, CODEX_UUID_2, 'block:b');
      archiveWith(identity, first, { reason: 'offline', status: 'pending' });
      archiveWith(identity, second, { reason: 'offline', status: 'pending' });
      const requests: ProviderArchiveRequest[] = [];
      const archiver: ConversationArchiver = {
        env: {},
        registry: new ProviderArchiveRegistry([
          {
            provider: 'codex',
            sync: (request) => {
              requests.push(request);
              // Whichever agent goes first, the other is restored while
              // its provider call is in flight.
              const other = request.conversationId === first ? second : first;
              identity.unarchiveConversation(other).unwrap();
              return Promise.resolve({ status: 'synced' });
            },
          },
        ]),
      };

      const counts = await reconcileProviderArchives(
        identity,
        archiver,
        host.id
      );

      expect(requests).toHaveLength(1);
      expect(counts.checked).toBe(1);
      expect(counts.synced).toBe(1);
    } finally {
      identity.close();
    }
  });

  test('leaves stored outcomes alone when run from another host', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const other = identity.ensureHost({ name: 'other' }).unwrap();
      const convId = bindWorker(identity, host.id, CODEX_UUID_1, 'block:a');
      archiveWith(identity, convId, { reason: 'offline', status: 'pending' });
      const archiver = {
        ...scriptedArchiver({ reason: 'remote host', status: 'unsupported' }),
        localHostId: other.id,
      };

      const counts = await reconcileProviderArchives(
        identity,
        archiver,
        host.id
      );

      expect(counts).toEqual({
        checked: 0,
        failed: 0,
        pending: 0,
        skipped: true,
        synced: 0,
        unsupported: 0,
      });
      expect(archiver.requests).toHaveLength(0);
      expect(
        identity.getConversationArchive(convId).unwrap().providerArchive?.status
      ).toBe('pending');
    } finally {
      identity.close();
    }
  });
});
