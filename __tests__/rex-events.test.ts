import { describe, expect, test } from 'bun:test';

import { registerAgent } from '../src/admin/store.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import type { ManagedRexSnapshot } from '../src/runtime/managed-reconcile.js';
import { createRexEventReconciler } from '../src/runtime/rex-event-reconciler.js';
import {
  createRexEventStream,
  parseRexEventLine,
} from '../src/runtime/rex-events.js';
import type {
  RexEvent,
  RexEventProcess,
  RexEventStreamState,
} from '../src/runtime/rex-events.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const encoder = new TextEncoder();

const fakeProcessFromChunks = (
  chunks: readonly string[],
  exitCode = 0
): RexEventProcess => {
  const { promise: exited, resolve } = Promise.withResolvers<number>();
  let closed = false;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
      closed = true;
      resolve(exitCode);
    },
  });
  return {
    exited,
    kill: () => {
      if (!closed) {
        closed = true;
        resolve(143);
      }
    },
    stdout,
  };
};

describe('Rex event stream parser and consumer', () => {
  test('parses session block, status, resume, exit, and unknown events cleanly', () => {
    expect(parseRexEventLine('')).toBeNull();
    expect(parseRexEventLine('not-json')).toBeNull();

    expect(
      parseRexEventLine(
        JSON.stringify({
          payload: {
            event: {
              payload: { block_id: 'block:1' },
              type: 'block_closed',
            },
            session_id: 'session:1',
          },
          type: 'session_event',
        })
      )
    ).toMatchObject({
      blockId: 'block:1',
      kind: 'block_closed',
      sessionId: 'session:1',
    });

    expect(
      parseRexEventLine(
        JSON.stringify({
          payload: {
            event: {
              payload: {
                block_id: 'block:1',
                creator_name: 'com.superlogical.terminal',
                name: 'program_resume_changed',
                payload: { count: 1 },
              },
              type: 'block_event',
            },
            session_id: 'session:1',
          },
          type: 'session_event',
        })
      )
    ).toMatchObject({
      blockId: 'block:1',
      creatorName: 'com.superlogical.terminal',
      kind: 'program_resume_changed',
      sessionId: 'session:1',
    });

    expect(
      parseRexEventLine(
        JSON.stringify({
          payload: {
            event: {
              payload: {
                block_id: 'block:1',
                creator_name: 'com.superlogical.terminal',
                name: 'program_status_changed',
                payload: { state: 'working' },
              },
              type: 'block_event',
            },
            session_id: 'session:1',
          },
          type: 'session_event',
        })
      )
    ).toMatchObject({
      blockId: 'block:1',
      kind: 'program_status_changed',
      sessionId: 'session:1',
    });

    expect(
      parseRexEventLine(
        JSON.stringify({
          payload: {
            event: {
              payload: {
                block_id: 'block:1',
                creator_name: 'com.superlogical.terminal',
                name: 'child_exited',
                payload: { exit_code: 0 },
              },
              type: 'block_event',
            },
            session_id: 'session:1',
          },
          type: 'session_event',
        })
      )
    ).toMatchObject({
      blockId: 'block:1',
      exitCode: 0,
      kind: 'child_exited',
    });

    expect(
      parseRexEventLine(JSON.stringify({ payload: {}, type: 'future_event' }))
    ).toMatchObject({
      kind: 'unknown',
      type: 'future_event',
    });
  });

  test('reassembles split NDJSON frames and reconnects cleanly across server restarts', async () => {
    const events: RexEvent[] = [];
    const states: RexEventStreamState[] = [];
    const commands: (readonly string[])[] = [];
    let spawnCount = 0;
    const controller = new AbortController();

    const firstEvent = JSON.stringify({
      payload: {
        event: { payload: { block_id: 'block:a' }, type: 'block_created' },
        session_id: 'session:1',
      },
      type: 'session_event',
    });
    const secondEvent = JSON.stringify({
      payload: {
        event: { payload: { block_id: 'block:a' }, type: 'block_closed' },
        session_id: 'session:1',
      },
      type: 'session_event',
    });

    const handle = createRexEventStream({
      baseBackoffMs: 10,
      maxBackoffMs: 20,
      onEvent: (event) => {
        events.push(event);
        if (events.length === 2) {
          controller.abort();
        }
      },
      onStateChange: (state) => {
        states.push(state);
      },
      server: 'unix:///tmp/rex.sock',
      signal: controller.signal,
      spawn: (command) => {
        commands.push(command);
        spawnCount += 1;
        if (spawnCount === 1) {
          // Split across arbitrary chunk boundaries, then disconnect (server restart).
          return fakeProcessFromChunks(
            [firstEvent.slice(0, 17), `${firstEvent.slice(17)}\n`],
            1
          );
        }
        return fakeProcessFromChunks([`${secondEvent}\n`], 0);
      },
    });

    await handle.done;

    expect(spawnCount).toBe(2);
    expect(commands[0]).toEqual([
      'rex',
      '-S',
      'unix:///tmp/rex.sock',
      '--autostart=false',
      'events',
      '--all',
      '--json',
    ]);
    expect(events.map((event) => event.kind)).toEqual([
      'block_created',
      'block_closed',
    ]);
    expect(states.map((state) => state.state)).toContain('reconnecting');
    expect(states.at(-1)?.state).toBe('stopped');
  });

  test('continues consuming events without stalling when onEvent rejects', async () => {
    const events: RexEvent[] = [];
    const errors: unknown[] = [];
    const controller = new AbortController();
    const first = JSON.stringify({
      payload: {
        event: { payload: { block_id: 'block:1' }, type: 'block_created' },
        session_id: 'session:1',
      },
      type: 'session_event',
    });
    const second = JSON.stringify({
      payload: {
        event: { payload: { block_id: 'block:2' }, type: 'block_created' },
        session_id: 'session:1',
      },
      type: 'session_event',
    });

    const handle = createRexEventStream({
      baseBackoffMs: 10,
      onError: (err) => {
        errors.push(err);
      },
      onEvent: (event) => {
        events.push(event);
        if (events.length === 1) {
          return Promise.reject(new Error('transient callback failure'));
        }
        controller.abort();
      },
      server: 'unix:///tmp/rex.sock',
      signal: controller.signal,
      spawn: () => fakeProcessFromChunks([`${first}\n${second}\n`]),
    });

    await handle.done;

    expect(events).toHaveLength(2);
    expect(errors).toHaveLength(1);
  });

  test('event-driven reconciler corroborates cross-session transfer before closing', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      let created = false;
      const workspace = ensureRexWorkspace(
        identity,
        {
          name: 'local',
          server: 'unix:///tmp/rex.sock',
          sessionLabel: 'radio-test',
        },
        {
          create: () => {
            created = true;
            return {
              id: 'session:source',
              starterBlockId: 'block:starter',
              starterWindowId: 'window:starter',
            };
          },
          instance: () => 'instance-1',
          sessions: () =>
            created ? [{ id: 'session:source', label: 'radio-test' }] : [],
        }
      ).unwrap();
      const registration = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad651',
        profileKey: 'default',
        provider: 'codex',
        stationId: workspace.stationId,
      }).unwrap();
      const runtime = {
        blockId: 'block:worker',
        processGeneration: 'gen-1',
        processPid: 4242,
        windowId: 'window:worker',
      };
      launchManagedAgent(
        identity,
        {
          ...registration,
          confirm: true,
          cwd: '/tmp/disposable',
          expectedGeneration: 0,
          idempotencyKey: 'launch-transfer-1',
          operatorReference: 'test:transfer',
          workspace,
        },
        { launch: () => runtime, verify: () => true }
      ).unwrap();

      let currentSnapshot: ManagedRexSnapshot = {
        blocks: [
          {
            blockId: runtime.blockId,
            process: {
              generation: runtime.processGeneration,
              lastExit: null,
              pid: runtime.processPid,
            },
            sessionId: 'session:review',
            windowId: runtime.windowId,
          },
        ],
        complete: true,
        instanceId: workspace.instanceId,
        server: workspace.server,
        sessions: [
          { label: workspace.sessionLabel, sessionId: workspace.sessionId },
          { label: 'radio-test-review', sessionId: 'session:review' },
        ],
      };

      const reconciliations: {
        kind: string;
        closed: boolean;
        state: string;
      }[] = [];
      const controller = new AbortController();
      const blockClosedSource = JSON.stringify({
        payload: {
          event: {
            payload: { block_id: runtime.blockId },
            type: 'block_closed',
          },
          session_id: 'session:source',
        },
        type: 'session_event',
      });
      const blockCreatedDest = JSON.stringify({
        payload: {
          event: {
            payload: { block_id: runtime.blockId },
            type: 'block_created',
          },
          session_id: 'session:review',
        },
        type: 'session_event',
      });
      const blockClosedDest = JSON.stringify({
        payload: {
          event: {
            payload: { block_id: runtime.blockId },
            type: 'block_closed',
          },
          session_id: 'session:review',
        },
        type: 'session_event',
      });

      let step = 0;
      const handle = createRexEventReconciler({
        baseBackoffMs: 10,
        client: {
          inspect: () => {
            step += 1;
            if (step === 1) {
              // First block_closed came from session.transfer_window; block is alive in session:review.
              return currentSnapshot;
            }
            // Second block_closed came from actual closure; block is absent everywhere.
            currentSnapshot = { ...currentSnapshot, blocks: [] };
            return currentSnapshot;
          },
        },
        identity,
        onReconciled: (trigger, results) => {
          const [first] = results;
          if (first) {
            reconciliations.push({
              closed: first.lifecycleClosed,
              kind: trigger.kind,
              state: first.state,
            });
          }
          if (reconciliations.length === 2) {
            controller.abort();
          }
        },
        server: workspace.server,
        signal: controller.signal,
        spawn: () =>
          fakeProcessFromChunks([
            `${blockClosedSource}\n${blockCreatedDest}\n${blockClosedDest}\n`,
          ]),
        stationId: workspace.stationId,
      });

      await handle.done;

      expect(reconciliations).toEqual([
        { closed: false, kind: 'block_closed', state: 'running' },
        { closed: true, kind: 'block_closed', state: 'missing' },
      ]);
    } finally {
      identity.close();
    }
  });
});
