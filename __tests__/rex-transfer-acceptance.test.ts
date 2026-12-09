import { expect, test } from 'bun:test';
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
import type { ManagedLaunchTarget } from '../src/runtime/managed-launch.js';
import { reconcileManagedLaunches } from '../src/runtime/managed-reconcile.js';
import { discoverRexCapabilities } from '../src/runtime/rex-capabilities.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import {
  createRexEventReconciler,
  resolveLiveBlockTarget,
} from '../src/runtime/rex-event-reconciler.js';
import type {
  RexEvent,
  RexEventStreamState,
} from '../src/runtime/rex-events.js';
import { createRexManagedReconcileClient } from '../src/runtime/rex-managed-reconcile.js';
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

test.skipIf(rexExecutable === null)(
  'isolated radio-test acceptance: help.all discovery, event stream reconnect, and transfer-safe reconciliation',
  async () => {
    if (rexExecutable === null) {
      return;
    }
    const tempDir = realpathSync(
      mkdtempSync(join(tmpdir(), 'dispatch-rex-xfer-'))
    );
    const socketPath = join(tempDir, 'rex.sock');
    const stateDir = join(tempDir, 'state');
    const workDir = join(tempDir, 'work');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const endpoint = `unix://${socketPath}`;
    let server = await startIsolatedRexServer(
      rexExecutable,
      socketPath,
      stateDir
    );
    const identity = openIdentityStore(':memory:').unwrap();

    try {
      // 1. Verify runtime help.all capability discovery on live Rex server.
      const caps = discoverRexCapabilities(endpoint);
      expect(caps.instanceId.length).toBeGreaterThan(0);
      expect(caps.features.transferWindow).toBe(true);
      expect(caps.features.targetResolve).toBe(true);
      expect(caps.features.programStatus).toBe(true);
      expect(caps.features.programResumeRecords).toBe(true);

      // 2. Ensure dedicated radio-test workspace and register a disposable conversation.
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

      // Create a second isolated session in the same ephemeral server to receive transferred windows.
      const destSession = invoke([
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

      const registration = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad699',
        profileKey: 'default',
        provider: 'codex',
        stationId: workspace.stationId,
      }).unwrap();

      // Launch a disposable long-lived process in radio-test to represent a live worker.
      const createdWindow = invoke([
        'do',
        '-e',
        `
        rex.call("session.attach", { session_id = rex.args.session_id })
        local win = rex.call("session.new_window", {
          session_id = rex.args.session_id,
          window_label = "radio-test-worker",
          focus = false,
          layout = { block = {
            flavor = "com.superlogical.terminal.shell",
            options = {
              command = { "/bin/sleep", "60" },
              cwd = rex.args.cwd,
              login = false,
              shell = "none",
              exit = { on_completion = true, quick_exit_threshold_ms = 0 },
            },
          }},
        })
        local proc = rex.call("com.superlogical.terminal.process", {
          session_id = rex.args.session_id,
          block_id = win.block_ids[1],
          args = {},
        })
        return { block_id = win.block_ids[1], window_id = win.window_id, pid = proc.child.pid }
        `,
        '--args',
        JSON.stringify({ cwd: workDir, session_id: workspace.sessionId }),
        '--json',
      ]) as { block_id: string; pid: number; window_id: string };

      // Record managed launch using the real block/window/pid from radio-test.
      const lstart = Bun.spawnSync(
        ['/bin/ps', '-ww', '-p', String(createdWindow.pid), '-o', 'lstart='],
        { stderr: 'pipe', stdout: 'pipe' }
      )
        .stdout.toString()
        .trim();
      expect(lstart.length).toBeGreaterThan(0);

      const managedReceipt = launchManagedAgent(
        identity,
        {
          ...registration,
          confirm: true,
          cwd: workDir,
          expectedGeneration: 0,
          idempotencyKey: 'radio-test-transfer-launch',
          operatorReference: 'test:radio-test-transfer',
          workspace,
        },
        {
          launch: () => ({
            blockId: createdWindow.block_id,
            processGeneration: lstart,
            processPid: createdWindow.pid,
            windowId: createdWindow.window_id,
          }),
          verify: () => true,
        }
      ).unwrap();

      const bindingBefore = identity
        .currentBinding(registration.canonicalConversationId)
        .unwrap();
      expect(bindingBefore).not.toBeNull();

      // Wrap the real Rex reconcile client so our disposable /bin/sleep process
      // reports its real lstart generation (without needing a real Codex TUI).
      const realReconcileClient = createRexManagedReconcileClient(endpoint);
      const reconcileClient = {
        inspect: (
          target: ManagedLaunchTarget,
          runtime: { blockId: string; windowId: string }
        ) => {
          const snapshot = realReconcileClient.inspect(target, runtime);
          return {
            ...snapshot,
            blocks: snapshot.blocks.map((block) =>
              block.blockId === createdWindow.block_id &&
              block.process?.pid === createdWindow.pid
                ? {
                    ...block,
                    process: {
                      ...block.process,
                      generation: lstart,
                    },
                  }
                : block
            ),
          };
        },
      };

      // 3. Start persistent rex events --all --json reconciler.
      const seenEvents: RexEvent[] = [];
      const seenStates: RexEventStreamState[] = [];
      const reconciliations: { closed: boolean; state: string }[] = [];
      const streamHandle = createRexEventReconciler({
        baseBackoffMs: 50,
        client: reconcileClient,
        identity,
        maxBackoffMs: 150,
        onEvent: (event) => {
          seenEvents.push(event);
        },
        onReconciled: (_trigger, results) => {
          for (const item of results) {
            reconciliations.push({
              closed: item.lifecycleClosed,
              state: item.state,
            });
          }
        },
        onStateChange: (state) => {
          seenStates.push(state);
        },
        server: endpoint,
        stationId: workspace.stationId,
      });

      try {
        await setTimeout(250);

        // 4. Transfer the live window from radio-test -> radio-test-review.
        invoke([
          'do',
          '-e',
          `
          local s1, s2, w = rex.args.s1, rex.args.s2, rex.args.w
          local _, e1 = rex.call("session.attach", { session_id = s1 })
          if e1 then error(tostring(e1)) end
          local _, e2 = rex.call("session.attach", { session_id = s2 })
          if e2 then error(tostring(e2)) end
          local res, err = rex.call("session.transfer_window", {
            session_id = s1,
            to_session_id = s2,
            window_id = w,
          })
          if err then error(tostring(err)) end
          return res
          `,
          '--args',
          JSON.stringify({
            s1: workspace.sessionId,
            s2: destSession.session_id,
            w: createdWindow.window_id,
          }),
          '--json',
        ]);

        // Wait for both source block_closed and destination block_created events.
        await waitFor(
          () =>
            seenEvents.some(
              (event) =>
                event.kind === 'block_closed' &&
                event.blockId === createdWindow.block_id &&
                event.sessionId === workspace.sessionId
            ) &&
            seenEvents.some(
              (event) =>
                event.kind === 'block_created' &&
                event.blockId === createdWindow.block_id &&
                event.sessionId === destSession.session_id
            ) &&
            reconciliations.length >= 1,
          5000
        );

        // Verify Dispatch preserved the binding and did NOT mark the transferred worker closed!
        const directReconcile = reconcileManagedLaunches(
          identity,
          workspace.stationId,
          reconcileClient
        ).unwrap();
        expect(directReconcile).toHaveLength(1);
        expect(directReconcile[0]).toMatchObject({
          conversationId: managedReceipt.canonicalConversationId,
          lifecycleClosed: false,
          state: 'running',
        });
        expect(
          identity.currentBinding(registration.canonicalConversationId).unwrap()
        ).toEqual(bindingBefore);

        // 5. Confirm follow-up routing resolves the live block in the destination session via target.resolve!
        const liveTarget = resolveLiveBlockTarget(
          endpoint,
          createdWindow.block_id,
          { expectedInstanceId: workspace.instanceId }
        );
        expect(liveTarget).toMatchObject({
          blockId: createdWindow.block_id,
          placement: 'placed',
          resolvedVia: 'target.resolve',
          sessionId: destSession.session_id,
          windowId: createdWindow.window_id,
        });

        // 6. Close the block in the destination session and verify cross-session absence closes the launch.
        invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.s2 })
          local res, err = rex.call("block.close", {
            session_id = rex.args.s2,
            block_id = rex.args.b,
          })
          if err then error(tostring(err)) end
          return res
          `,
          '--args',
          JSON.stringify({
            b: createdWindow.block_id,
            s2: destSession.session_id,
          }),
          '--json',
        ]);

        await waitFor(
          () =>
            reconciliations.some(
              (entry) => entry.closed && entry.state === 'missing'
            ),
          5000
        );
        expect(
          resolveLiveBlockTarget(endpoint, createdWindow.block_id, {
            expectedInstanceId: workspace.instanceId,
          })
        ).toBeNull();

        // 7. Verify clean reconnect across server restart.
        await server.stop();
        await waitFor(
          () => seenStates.some((state) => state.state === 'reconnecting'),
          5000
        );
        const statesBeforeRestart = seenStates.length;
        server = await startIsolatedRexServer(
          rexExecutable,
          socketPath,
          stateDir
        );
        await waitFor(
          () =>
            seenStates
              .slice(statesBeforeRestart)
              .some((state) => state.state === 'connected'),
          5000
        );
        await setTimeout(250);
        const eventsBeforeReconnect = seenEvents.length;
        invoke([
          'do',
          '-e',
          `return rex.call("session.create", { label = "radio-test-reconnected" })`,
          '--json',
        ]);
        await waitFor(
          () =>
            seenEvents
              .slice(eventsBeforeReconnect)
              .some(
                (event) =>
                  event.kind === 'session_created' &&
                  event.label === 'radio-test-reconnected'
              ),
          5000
        );
      } finally {
        await streamHandle.close();
      }
    } finally {
      identity.close();
      await server.stop();
      rmSync(tempDir, { force: true, recursive: true });
    }
  },
  25_000
);
