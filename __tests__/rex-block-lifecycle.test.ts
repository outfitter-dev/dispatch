import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { registerAgent } from '../src/admin/store.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import { reconcileManagedLaunches } from '../src/runtime/managed-reconcile.js';
import { createRexBlockLifecycleClient } from '../src/runtime/rex-block-lifecycle.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const rexExecutable = Bun.which('rex');

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 25
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await setTimeout(intervalMs);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
};

const startIsolatedRexServer = async (
  executable: string,
  socketPath: string,
  stateDir: string
): Promise<{ stop: () => Promise<void> }> => {
  const endpoint = `unix://${socketPath}`;
  const proc = Bun.spawn(
    [
      executable,
      'server',
      'run',
      '--listen',
      endpoint,
      '--state-dir',
      stateDir,
      '--restore=false',
      '--config',
      '/dev/null',
    ],
    { stderr: 'ignore', stdin: 'ignore', stdout: 'ignore' }
  );
  await waitFor(() => existsSync(socketPath), 5000, 25);
  return {
    stop: async () => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // Already stopped.
      }
      await Promise.race([proc.exited, setTimeout(3000)]);
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already stopped.
      }
    },
  };
};

describe('Detached and floating Rex block lifecycle', () => {
  test('managed launch and reconciliation accept detached and floating-layer receipts', () => {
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
              id: 'session:owned',
              starterBlockId: 'block:starter',
              starterWindowId: 'window:starter',
            };
          },
          instance: () => 'instance-1',
          sessions: () =>
            created ? [{ id: 'session:owned', label: 'radio-test' }] : [],
        }
      ).unwrap();

      const detachedAgent = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad701',
        profileKey: 'default',
        provider: 'codex',
        stationId: workspace.stationId,
      }).unwrap();

      const detachedLaunch = launchManagedAgent(
        identity,
        {
          ...detachedAgent,
          confirm: true,
          cwd: '/tmp/disposable',
          expectedGeneration: 0,
          idempotencyKey: 'launch-detached',
          operatorReference: 'test:detached',
          placement: 'detached',
          workspace,
        },
        {
          launch: (target) => {
            expect(target.placement).toBe('detached');
            return {
              blockId: 'block:detached',
              layerId: null,
              placement: 'detached',
              processGeneration: 'gen-det',
              processPid: 2001,
              windowId: null,
            };
          },
          verify: () => true,
        }
      ).unwrap();

      expect(detachedLaunch.runtime.windowId).toBeNull();
      expect(detachedLaunch.runtime.placement).toBe('detached');

      const floatAgent = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad702',
        profileKey: 'default',
        provider: 'codex',
        stationId: workspace.stationId,
      }).unwrap();

      const floatLaunch = launchManagedAgent(
        identity,
        {
          ...floatAgent,
          confirm: true,
          cwd: '/tmp/disposable',
          expectedGeneration: 0,
          idempotencyKey: 'launch-float',
          operatorReference: 'test:float',
          placement: 'float',
          workspace,
        },
        {
          launch: (target) => {
            expect(target.placement).toBe('float');
            return {
              blockId: 'block:floated',
              layerId: 'layer:floated',
              placement: 'float',
              processGeneration: 'gen-flt',
              processPid: 2002,
              windowId: workspace.starterWindowId,
            };
          },
          verify: () => true,
        }
      ).unwrap();

      expect(floatLaunch.runtime.layerId).toBe('layer:floated');

      const reconciled = reconcileManagedLaunches(
        identity,
        workspace.stationId,
        {
          inspect: (_target, runtime) => ({
            blocks:
              runtime.blockId === 'block:detached'
                ? [
                    {
                      blockId: 'block:detached',
                      process: {
                        generation: 'gen-det',
                        lastExit: null,
                        pid: 2001,
                      },
                      sessionId: workspace.sessionId,
                      windowId: null,
                    },
                  ]
                : [
                    {
                      blockId: 'block:floated',
                      process: {
                        generation: 'gen-flt',
                        lastExit: null,
                        pid: 2002,
                      },
                      sessionId: workspace.sessionId,
                      windowId: workspace.starterWindowId,
                    },
                  ],
            complete: true,
            instanceId: workspace.instanceId,
            server: workspace.server,
            sessions: [
              { label: workspace.sessionLabel, sessionId: workspace.sessionId },
            ],
          }),
        }
      ).unwrap();

      expect(reconciled).toHaveLength(2);
      expect(reconciled.every((item) => item.state === 'running')).toBe(true);
    } finally {
      identity.close();
    }
  });

  test('decoupled client.perform surfacing never retries on timeout and scales outer invoker timeout', () => {
    let calls = 0;
    const seenTimeouts: (number | undefined)[] = [];
    const client = createRexBlockLifecycleClient('unix:///tmp/rex.sock', {
      invoke: (_args, opts) => {
        calls += 1;
        seenTimeouts.push(opts?.timeoutMs);
        if (calls === 1) {
          return {
            block_id: 'block:work-1',
            layer_id: 'layer:float-1',
            restored_layer: true,
            session_id: 'session:review',
            window_id: 'window:review-1',
          };
        }
        return {
          action: 'window.focus',
          client_id: 'client:mac-1',
          error: 'deadline exceeded waiting for client',
          status: 'timed_out',
        };
      },
    });

    const result = client
      .focus({
        blockId: 'block:work-1',
        expectedInstanceId: 'inst-1',
        surfaceClient: {
          action: 'window.focus',
          clientId: 'client:mac-1',
          timeoutMs: 15_000,
        },
      })
      .unwrap();

    // Exactly 1 focus call + 1 single-shot client surfacing call (zero retries!).
    expect(calls).toBe(2);
    expect(seenTimeouts[1]).toBe(17_000);
    expect(result).toEqual({
      blockId: 'block:work-1',
      clientSurface: {
        action: 'window.focus',
        attempted: true,
        clientId: 'client:mac-1',
        performedBy: null,
        retried: false,
        status: 'timed_out',
      },
      layerId: 'layer:float-1',
      restoredLayer: true,
      sessionId: 'session:review',
      windowId: 'window:review-1',
    });
  });

  test('rejects unplaced anchor in split mode and validates transfer requirements', () => {
    const client = createRexBlockLifecycleClient('unix:///tmp/rex.sock', {
      invoke: () => ({ error: 'anchor_not_placed' }),
    });

    const splitErr = client.attach({
      anchorBlockId: 'block:detached-anchor',
      blockId: 'block:worker',
      mode: 'split',
    });
    expect(splitErr.isErr()).toBe(true);

    const transferErr = client.attach({
      blockId: 'block:worker',
      mode: 'transfer',
    });
    expect(transferErr.isErr()).toBe(true);
  });

  test.skipIf(rexExecutable === null)(
    'isolated radio-test acceptance: detached/float launch, attach/detach/focus, and transfer-safe target.resolve',
    async () => {
      if (rexExecutable === null) {
        return;
      }
      const tempDir = realpathSync(
        mkdtempSync(join(tmpdir(), 'dispatch-rex-lifecycle-'))
      );
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'state');
      mkdirSync(stateDir, { recursive: true });
      const endpoint = `unix://${socketPath}`;
      const server = await startIsolatedRexServer(
        rexExecutable,
        socketPath,
        stateDir
      );
      const identity = openIdentityStore(':memory:').unwrap();

      try {
        const workspace = ensureRexWorkspace(
          identity,
          {
            name: 'local',
            server: endpoint,
            sessionLabel: 'radio-test',
          },
          createRexWorkspaceClient(endpoint)
        ).unwrap();

        const invoke = createRexInvoker(endpoint);
        const lifecycle = createRexBlockLifecycleClient(endpoint);

        // 1. Create a detached disposable block inside radio-test.
        const detached = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          local res, err = rex.call("session.new_block", {
            session_id = rex.args.sid,
            flavor = "com.superlogical.terminal.shell",
            label = "radio-test-detached",
            idempotency_key = "radio-det-1",
            options = {
              command = { "/bin/sleep", "60" },
              shell = "none",
              exit = { on_completion = true },
            },
          })
          if err then error(tostring(err)) end
          return res
          `,
          '--args',
          JSON.stringify({ sid: workspace.sessionId }),
          '--json',
        ]) as { block_id: string };

        // Focusing a detached block refuses cleanly rather than mutating unexpectedly.
        expect(
          lifecycle
            .focus({
              blockId: detached.block_id,
              expectedInstanceId: workspace.instanceId,
            })
            .isErr()
        ).toBe(true);

        // 2. Attach detached block into a floating layer in one action.
        const floated = lifecycle
          .attach({
            anchorBlockId: workspace.starterBlockId,
            blockId: detached.block_id,
            expectedInstanceId: workspace.instanceId,
            mode: 'float',
          })
          .unwrap();
        expect(floated).toMatchObject({
          action: 'floated',
          blockId: detached.block_id,
          layerState: 'normal',
          sessionId: workspace.sessionId,
          windowId: workspace.starterWindowId,
        });
        expect(floated.layerId).toMatch(/^layer:/);

        // 3. One-action toggle minimizes the floating layer.
        const minimized = lifecycle
          .attach({
            blockId: detached.block_id,
            expectedInstanceId: workspace.instanceId,
            mode: 'float',
          })
          .unwrap();
        expect(minimized.action).toBe('minimized');
        expect(minimized.layerState).toBe('minimized');

        // 4. Focus restores the minimized floating layer and focuses the block.
        const focused = lifecycle
          .focus({
            blockId: detached.block_id,
            expectedInstanceId: workspace.instanceId,
            surfaceClient: {
              action: 'window.focus',
              timeoutMs: 1000,
            },
          })
          .unwrap();
        expect(focused).toMatchObject({
          blockId: detached.block_id,
          restoredLayer: true,
          sessionId: workspace.sessionId,
          windowId: workspace.starterWindowId,
        });
        // No GUI client attached to this isolated server -> cleanly reports unavailable without failing server focus.
        expect(focused.clientSurface.status).toBe('unavailable');
        expect(focused.clientSurface.retried).toBe(false);

        // 5. Split-place the block next to the starter block, then detach while keeping process alive.
        const split = lifecycle
          .attach({
            anchorBlockId: workspace.starterBlockId,
            blockId: detached.block_id,
            direction: 'horizontal',
            expectedInstanceId: workspace.instanceId,
            mode: 'split',
            ratio: 0.5,
            side: 'after',
          })
          .unwrap();
        expect(split.action).toBe('split');

        const detachedAgain = lifecycle
          .detach({
            blockId: detached.block_id,
            expectedInstanceId: workspace.instanceId,
          })
          .unwrap();
        expect(detachedAgain).toMatchObject({
          action: 'detached',
          blockId: detached.block_id,
          windowId: null,
        });

        // Confirm process is still running after detach!
        const processInfo = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          return rex.call("com.superlogical.terminal.process", {
            session_id = rex.args.sid,
            block_id = rex.args.bid,
            args = {},
          })
          `,
          '--args',
          JSON.stringify({
            bid: detached.block_id,
            sid: workspace.sessionId,
          }),
          '--json',
        ]) as { child?: { pid: number }; last_exit?: unknown };
        expect(processInfo.child?.pid).toBeGreaterThan(0);
        expect(processInfo.last_exit ?? null).toBeNull();

        // 6. Create a second session, place the block in a new window, transfer it, and verify focus resolves transfer-safely!
        const reviewSession = invoke([
          'do',
          '-e',
          `return rex.call("session.create", {
            label = "radio-test-review",
            initial_windows = {{ layout = { block = {
              flavor = "com.superlogical.terminal.shell",
              options = { command = { "/usr/bin/true" }, shell = "none", exit = { on_completion = false } },
            }}}},
          })`,
          '--json',
        ]) as { session_id: string };

        const transferredWindow = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          return rex.call("session.new_window", {
            session_id = rex.args.sid,
            window_label = "radio-test-xfer-win",
            focus = false,
            layout = { block = {
              flavor = "com.superlogical.terminal.shell",
              options = { command = { "/bin/sleep", "60" }, shell = "none", exit = { on_completion = true } },
            }},
          })
          `,
          '--args',
          JSON.stringify({ sid: workspace.sessionId }),
          '--json',
        ]) as { block_ids: [string]; window_id: string };

        const transferred = lifecycle
          .attach({
            blockId: transferredWindow.block_ids[0],
            expectedInstanceId: workspace.instanceId,
            mode: 'transfer',
            toSessionId: reviewSession.session_id,
          })
          .unwrap();
        expect(transferred).toMatchObject({
          action: 'transferred',
          blockId: transferredWindow.block_ids[0],
          sessionId: reviewSession.session_id,
          windowId: transferredWindow.window_id,
        });

        // Unrelated blocks in another session are refused when workspace authority is enforced.
        const unauthorizedFocus = lifecycle.focus({
          authorizedBlockIds: new Set(),
          authorizedSessionId: workspace.sessionId,
          blockId: transferredWindow.block_ids[0],
          expectedInstanceId: workspace.instanceId,
        });
        expect(unauthorizedFocus.isErr()).toBe(true);

        // Focus uses target.resolve({ kinds: ["session"], queries: [block_id] }) and resolves the new session in one call when the block is an active managed launch!
        const postTransferFocus = lifecycle
          .focus({
            authorizedBlockIds: new Set([transferredWindow.block_ids[0]]),
            authorizedSessionId: workspace.sessionId,
            blockId: transferredWindow.block_ids[0],
            expectedInstanceId: workspace.instanceId,
          })
          .unwrap();
        expect(postTransferFocus).toMatchObject({
          blockId: transferredWindow.block_ids[0],
          sessionId: reviewSession.session_id,
          windowId: transferredWindow.window_id,
        });
      } finally {
        identity.close();
        await server.stop();
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    20_000
  );
});
