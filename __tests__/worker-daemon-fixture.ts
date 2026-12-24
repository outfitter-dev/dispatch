import { randomUUID } from 'node:crypto';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import type { ManagedRexSnapshot } from '../src/runtime/managed-reconcile.js';
import type { RexEventProcess } from '../src/runtime/rex-events.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import {
  migrateWorkerOwnership,
  recordWorkerOwnership,
} from '../src/runtime/worker-ownership.js';
import type { IdentityStore } from '../src/store/identity/store.js';

export const TEST_REX_SERVER = 'unix:///tmp/dispatch-test-rex.sock';

/** A random UUID in the version-7 shape the Codex queue accepts as a thread id. */
export const codexThreadId = (): string =>
  randomUUID()
    .replace(/^(.{14})./, '$17')
    .replace(/^(.{19})./, '$1a');

export interface TestAgent {
  readonly id: string;
  readonly nativeSessionId: string;
}

export const registerTestAgent = (
  identity: IdentityStore,
  hostId: string,
  options: Readonly<{
    blockId?: string;
    manage?: boolean;
    provider?: 'claude' | 'codex';
  }> = {}
): TestAgent => {
  const nativeSessionId = codexThreadId();
  const provider = options.provider ?? 'codex';
  const registered = registerAgent(identity, {
    hostId,
    nativeSessionId,
    profileKey: 'default',
    provider,
  }).unwrap();
  if (options.manage === true) {
    authorizeAgent(identity, {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: 0,
      hostId,
      nativeSessionId,
      operatorReference: 'test-operator',
      profileKey: 'default',
      provider,
      ...(options.blockId === undefined
        ? {}
        : {
            rexBlockId: options.blockId,
            rexInstanceId: 'inst-1',
            rexServer: TEST_REX_SERVER,
            rexSessionId: 'session:1',
          }),
    }).unwrap();
  }
  return { id: registered.canonicalConversationId, nativeSessionId };
};

/** A controllable stand-in for one `rex events` process. */
export interface FakeRexEventProcess extends RexEventProcess {
  line(event: unknown): void;
}

export const fakeRexEvents = (): {
  processes: FakeRexEventProcess[];
  spawn: () => RexEventProcess;
} => {
  const processes: FakeRexEventProcess[] = [];
  const encoder = new TextEncoder();
  const spawn = (): RexEventProcess => {
    const exit = Promise.withResolvers<number>();
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let ended = false;
    const stdout = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
    });
    const child: FakeRexEventProcess = {
      exited: exit.promise,
      kill: () => {
        if (!ended) {
          ended = true;
          controller?.close();
          exit.resolve(0);
        }
      },
      line: (event) => {
        controller?.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      },
      stdout,
    };
    processes.push(child);
    return child;
  };
  return { processes, spawn };
};

export const rexBlockEvent = (
  blockId: string,
  name: string,
  payload: Readonly<Record<string, unknown>> = {}
): unknown => ({
  payload: {
    event: {
      payload: { block_id: blockId, creator_name: 'codex', name, payload },
      type: 'block_event',
    },
    session_id: 'session:owned',
  },
  type: 'session_event',
});

export const rexBlockClosed = (blockId: string): unknown => ({
  payload: {
    event: { payload: { block_id: blockId }, type: 'block_closed' },
    session_id: 'session:owned',
  },
  type: 'session_event',
});

/** An owned Rex workspace recorded through a stand-in Rex client. */
export const ensureTestWorkspace = (identity: IdentityStore) => {
  let created = false;
  return ensureRexWorkspace(
    identity,
    { name: 'local', server: TEST_REX_SERVER, sessionLabel: 'dispatch' },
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
};

/**
 * A parent and a managed child launched into block:child, with snapshots that
 * report the child's process as running or as exited with code 7.
 */
export const launchOwnedChild = (identity: IdentityStore) => {
  const workspace = ensureTestWorkspace(identity);
  const register = () =>
    registerAgent(identity, {
      hostId: workspace.hostId,
      nativeSessionId: codexThreadId(),
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
  const parent = register();
  const child = register();
  launchManagedAgent(
    identity,
    {
      ...child,
      confirm: true,
      cwd: '/tmp/dispatch-test',
      expectedGeneration: 0,
      idempotencyKey: 'launch-child',
      operatorReference: 'test-operator',
      workspace,
    },
    {
      launch: () => ({
        blockId: 'block:child',
        processGeneration: 'generation-1',
        processPid: 123,
        windowId: 'window:child',
      }),
      verify: () => true,
    }
  ).unwrap();
  migrateWorkerOwnership(identity.databaseConnection());
  recordWorkerOwnership(identity, {
    childConversationId: child.canonicalConversationId,
    hostId: workspace.hostId,
    outliveParent: false,
    parentConversationId: parent.canonicalConversationId,
  }).unwrap();
  const running: ManagedRexSnapshot = {
    blocks: [
      {
        blockId: 'block:child',
        process: { generation: 'generation-1', lastExit: null, pid: 123 },
        sessionId: 'session:owned',
        windowId: 'window:child',
      },
    ],
    complete: true,
    instanceId: 'instance-one',
    server: workspace.server,
    sessions: [{ label: 'dispatch', sessionId: 'session:owned' }],
  };
  const exited: ManagedRexSnapshot = {
    ...running,
    blocks: [
      {
        blockId: 'block:child',
        process: {
          generation: 'generation-1',
          lastExit: { exitCode: 7 },
          pid: null,
        },
        sessionId: 'session:owned',
        windowId: 'window:child',
      },
    ],
  };
  const database = identity.databaseConnection();
  return {
    child,
    exited,
    hostId: workspace.hostId,
    launchState: (): string | null =>
      database
        .query<{ state: string }, []>('SELECT state FROM managed_rex_launches')
        .get()?.state ?? null,
    parent,
    parentNotices: (): number =>
      database
        .query<{ total: number }, [string]>(
          'SELECT count(*) AS total FROM inbox_messages WHERE recipient_actor_id = ?'
        )
        .get(parent.canonicalConversationId)?.total ?? 0,
    running,
    workspace,
  };
};
