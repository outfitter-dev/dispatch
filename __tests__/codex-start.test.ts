import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { registerAgent } from '../src/admin/store.js';
import { createActorMcpBoundary } from '../src/mcp-actor.js';
import {
  resolveActorByLaunchToken,
  startColdCodexAgent,
} from '../src/runtime/codex-start.js';
import { inspectTerminalScreen } from '../src/runtime/output-visibility.js';
import { discoverRexCapabilities } from '../src/runtime/rex-capabilities.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import {
  buildActorMcpCodexArgs,
  buildCodexCommand,
} from '../src/runtime/rex-codex-start.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import {
  listChildWorkers,
  listChildrenToTeardown,
  notifyParentOfChildTransition,
} from '../src/runtime/worker-ownership.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';

const rexExecutable = Bun.which('rex');

const setupWorkspace = () => {
  const identity = openIdentityStore(':memory:').unwrap();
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
  return { identity, workspace };
};

describe('Codex cold-start launch, readiness gate, actor wiring, and parent ownership', () => {
  test('cold-starts interactive Codex, captures UUID, registers/authorizes, wires launch-token actor MCP, and delivers opening prompt', async () => {
    const { identity, workspace } = setupWorkspace();
    try {
      const parent = registerAgent(identity, {
        hostId: workspace.hostId,
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad800',
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();

      const deliveredPrompts: string[] = [];
      const started = await startColdCodexAgent(
        identity,
        {
          confirm: true,
          cwd: '/tmp/disposable',
          hostId: workspace.hostId,
          idempotencyKey: 'cold-start-1',
          initialPrompt: 'Inspect the failing test.',
          mode: 'interactive',
          operatorReference: 'test:cold-start',
          outliveParent: false,
          parentConversationId: parent.canonicalConversationId,
          placement: 'detached',
          readinessTimeoutMs: 500,
          workspace,
        },
        {
          deliverPrompt: ({ prompt }) => {
            deliveredPrompts.push(prompt);
            return Promise.resolve(true);
          },
          spawnColdCodex: () => ({
            blockId: 'block:codex-cold-1',
            cliVersion: '0.170.0',
            layerId: null,
            placement: 'detached',
            processGeneration: 'gen-cold-1',
            processPid: 3100,
            windowId: null,
          }),
          waitForReadiness: () =>
            Promise.resolve({
              nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
              source: 'hook_session_start',
            }),
        }
      );
      const receipt = started.unwrap();

      expect(receipt).toMatchObject({
        artifactPath: null,
        blockId: 'block:codex-cold-1',
        created: true,
        firstMessageSent: true,
        generation: 1,
        mode: 'interactive',
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
        outliveParent: false,
        parentConversationId: parent.canonicalConversationId,
        placement: 'detached',
        readiness: 'ready',
      });
      expect(deliveredPrompts).toEqual(['Inspect the failing test.']);
      const canonicalId = receipt.canonicalConversationId;
      expect(canonicalId).not.toBeNull();
      if (canonicalId === null) {
        throw new Error('expected canonicalConversationId');
      }
      expect(
        identity.currentBinding(canonicalId).unwrap()?.launchedCliVersion
      ).toBe('0.170.0');

      // Actor MCP boundary resolves dynamically from DISPATCH_NEXT_LAUNCH_TOKEN!
      const resolvedActor = resolveActorByLaunchToken(
        identity,
        receipt.launchToken
      );
      expect(resolvedActor).toEqual({
        actorId: canonicalId,
        generation: 1,
        nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad801',
        profileKey: 'default',
        provider: 'codex',
      });
      const boundary = createActorMcpBoundary(
        { DISPATCH_NEXT_LAUNCH_TOKEN: receipt.launchToken },
        { identity }
      ).unwrap();
      expect(boundary.actor.actorId).toBe(canonicalId);

      // Parent/child ownership & teardown filtering + parent inbox notification.
      expect(
        listChildWorkers(identity, parent.canonicalConversationId)
      ).toHaveLength(1);
      expect(
        listChildrenToTeardown(identity, parent.canonicalConversationId)
      ).toHaveLength(1);

      const inbox = new InboxStore(identity);
      const notice = notifyParentOfChildTransition(identity, inbox, {
        childConversationId: canonicalId,
        detail: 'Waiting for permission approval',
        eventId: 'evt-block-1',
        kind: 'blocked',
      }).unwrap();
      expect(notice.notified).toBe(true);
      const parentMessages = inbox
        .listInbox(parent.canonicalConversationId)
        .unwrap();
      expect(parentMessages).toHaveLength(1);
      expect(parentMessages[0]?.body).toContain('blocked');

      // Replaying the same idempotency key returns the stored receipt without spawning again.
      const replayResult = await startColdCodexAgent(
        identity,
        {
          confirm: true,
          cwd: '/tmp/disposable',
          hostId: workspace.hostId,
          idempotencyKey: 'cold-start-1',
          initialPrompt: 'Inspect the failing test.',
          mode: 'interactive',
          operatorReference: 'test:cold-start',
          outliveParent: false,
          parentConversationId: parent.canonicalConversationId,
          placement: 'detached',
          readinessTimeoutMs: 500,
          workspace,
        },
        {
          spawnColdCodex: () => {
            throw new Error('must not spawn on replay');
          },
          waitForReadiness: () => {
            throw new Error('must not wait on replay');
          },
        }
      );
      const replay = replayResult.unwrap();
      expect(replay.created).toBe(false);
      expect(replay.blockId).toBe('block:codex-cold-1');
    } finally {
      identity.close();
    }
  });

  test('gives the worker the requested name, and refuses one that is taken before it starts anything', async () => {
    const { identity, workspace } = setupWorkspace();
    try {
      let started = 0;
      const start = async (
        idempotencyKey: string,
        alias?: string,
        beforeReady?: () => void
      ) =>
        await startColdCodexAgent(
          identity,
          {
            ...(alias === undefined ? {} : { alias }),
            confirm: true,
            cwd: '/tmp/disposable',
            hostId: workspace.hostId,
            idempotencyKey,
            operatorReference: 'test:alias',
            workspace,
          },
          {
            spawnColdCodex: () => {
              started += 1;
              return {
                blockId: `block:named-${started}`,
                layerId: null,
                placement: 'detached',
                processGeneration: `gen-${started}`,
                processPid: 3200 + started,
                windowId: null,
              };
            },
            waitForReadiness: () => {
              beforeReady?.();
              return Promise.resolve({
                nativeSessionId: `018f1f04-95d1-7b31-b90f-fdfb913ad8a${started}`,
                source: 'hook_session_start',
              });
            },
          }
        );
      const named = await start('named', '@Reviewer');
      const first = named.unwrap();
      expect(first.alias).toBe('Reviewer');
      expect(
        identity
          .resolveConversation({
            hostId: workspace.hostId,
            reference: 'reviewer',
          })
          .unwrap().id
      ).toBe(first.canonicalConversationId ?? '');
      const replayed = await start('named', '@Reviewer');
      expect(replayed.unwrap()).toMatchObject({
        alias: 'Reviewer',
        created: false,
      });

      const taken = await start('taken', 'reviewer');
      expect(taken.isErr() && taken.error.name).toBe('AlreadyExistsError');
      expect(started).toBe(1);
      expect(taken.isErr() && taken.error.message).toContain(
        first.canonicalConversationId ?? 'missing'
      );
      const renamed = await start('taken', 'other');
      expect(renamed.unwrap().alias).toBe('other');

      const raced = await start('raced', 'late', () => {
        identity
          .assignAlias({
            alias: 'late',
            conversationId: first.canonicalConversationId ?? '',
          })
          .unwrap();
      });
      expect(raced.unwrap()).toMatchObject({ alias: null, readiness: 'ready' });
      const unnamed = await start('unnamed');
      expect(unnamed.unwrap().alias).toBeNull();
    } finally {
      identity.close();
    }
  });

  test('readiness gate timeout leaves screen untouched and returns firstMessageSent: false', async () => {
    const { identity, workspace } = setupWorkspace();
    try {
      let promptCalled = false;
      const stalled = await startColdCodexAgent(
        identity,
        {
          confirm: true,
          cwd: '/tmp/disposable',
          hostId: workspace.hostId,
          idempotencyKey: 'cold-start-stall',
          initialPrompt: 'Do not send this while stalled on trust prompt',
          operatorReference: 'test:stall',
          placement: 'float',
          readinessTimeoutMs: 25,
          workspace,
        },
        {
          deliverPrompt: () => {
            promptCalled = true;
            return Promise.resolve(true);
          },
          spawnColdCodex: () => ({
            blockId: 'block:stalled',
            layerId: 'layer:stalled',
            placement: 'float',
            processGeneration: 'gen-stall',
            processPid: 3200,
            windowId: workspace.starterWindowId,
          }),
          waitForReadiness: () => Promise.resolve(null),
        }
      );
      const receipt = stalled.unwrap();

      expect(promptCalled).toBe(false);
      expect(receipt).toMatchObject({
        blockId: 'block:stalled',
        canonicalConversationId: null,
        firstMessageSent: false,
        nativeSessionId: null,
        readiness: 'timed_out',
      });
    } finally {
      identity.close();
    }
  });

  test('oneshot mode persists private markdown artifact, respects --outlive-parent, and auto-closes block', async () => {
    const { identity, workspace } = setupWorkspace();
    const artifactDir = mkdtempSync(join(tmpdir(), 'dispatch-oneshot-'));
    try {
      const parent = registerAgent(identity, {
        hostId: workspace.hostId,
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad810',
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();

      const closedBlocks: string[] = [];
      const oneshotResult = await startColdCodexAgent(
        identity,
        {
          confirm: true,
          cwd: '/tmp/disposable',
          hostId: workspace.hostId,
          idempotencyKey: 'cold-oneshot-1',
          initialPrompt: 'Summarize the diff.',
          mode: 'oneshot',
          oneshotArtifactDir: artifactDir,
          oneshotWaitMs: 200,
          operatorReference: 'test:oneshot',
          outliveParent: true,
          parentConversationId: parent.canonicalConversationId,
          placement: 'detached',
          readinessTimeoutMs: 200,
          workspace,
        },
        {
          closeBlock: (blockId) => {
            closedBlocks.push(blockId);
          },
          deliverPrompt: () => Promise.resolve(true),
          readOneshotOutput: () =>
            Promise.resolve('# Summary\nAll checks passed.'),
          spawnColdCodex: () => ({
            blockId: 'block:oneshot-1',
            layerId: null,
            placement: 'detached',
            processGeneration: 'gen-one',
            processPid: 3300,
            windowId: null,
          }),
          waitForReadiness: () =>
            Promise.resolve({
              nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad811',
              source: 'hook_session_start',
            }),
        }
      );
      const receipt = oneshotResult.unwrap();

      expect(receipt.mode).toBe('oneshot');
      expect(receipt.outliveParent).toBe(true);
      expect(closedBlocks).toEqual(['block:oneshot-1']);
      const { artifactPath } = receipt;
      expect(artifactPath).not.toBeNull();
      if (artifactPath === null) {
        throw new Error('expected artifactPath');
      }
      expect(readFileSync(artifactPath, 'utf-8')).toBe(
        '# Summary\nAll checks passed.\n'
      );
      expect(statSync(artifactPath).mode % 0o1000).toBe(0o600);
      // Because outliveParent is true, teardown-on-parent-exit skips this child!
      expect(
        listChildrenToTeardown(identity, parent.canonicalConversationId)
      ).toHaveLength(0);
    } finally {
      identity.close();
      rmSync(artifactDir, { force: true, recursive: true });
    }
  });

  test("passes a role's Codex options to the launch, before the ones Dispatch adds", async () => {
    const { identity, workspace } = setupWorkspace();
    const codexArgs = ['--model', 'gpt-5'];
    const launched: (readonly string[] | undefined)[] = [];
    try {
      await startColdCodexAgent(
        identity,
        {
          codexArgs,
          confirm: true,
          cwd: '/tmp/disposable',
          hostId: workspace.hostId,
          idempotencyKey: 'cold-start-role',
          operatorReference: 'test:cold-start',
          readinessTimeoutMs: 100,
          workspace,
        },
        {
          deliverPrompt: () => Promise.resolve(true),
          spawnColdCodex: (input) => {
            launched.push(input.codexArgs);
            return null;
          },
          waitForReadiness: () => Promise.resolve(null),
        }
      );
      expect(launched).toEqual([codexArgs]);
    } finally {
      identity.close();
    }
    const command = buildCodexCommand('/bin/codex', codexArgs, '/mcp.ts');
    expect(command.slice(0, 3)).toEqual(['/bin/codex', ...codexArgs]);
    expect(command.slice(3)).toEqual(buildActorMcpCodexArgs('/mcp.ts'));
  });

  test('builds Codex actor MCP CLI config arguments cleanly', () => {
    const args = buildActorMcpCodexArgs('/abs/bin/mcp-actor.ts');
    expect(args[0]).toBe('--no-alt-screen');
    expect(args).toContain('-c');
    expect(
      args.some((arg) => arg.startsWith('mcp_servers.dispatch_next.command='))
    ).toBe(true);
    expect(
      args.some((arg) =>
        arg.includes('mcp_servers.dispatch_next.args=["/abs/bin/mcp-actor.ts"]')
      )
    ).toBe(true);
  });

  test('forwards initialPrompt to waitForReadiness (never argv), carries sinceIso to oneshot reader, skips duplicate deliverPrompt, and persists submitted state on timeout replay', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const artifactDir = mkdtempSync(join(tmpdir(), 'dispatch-oneshot-since-'));
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
      const workspace = {
        created: false,
        hostId: host.id,
        instanceId: 'inst-stdin',
        server: 'unix:///tmp/stdin.sock',
        sessionId: 'session:stdin',
        sessionLabel: 'dispatch',
        starterBlockId: 'block:starter',
        starterWindowId: 'window:starter',
      };

      // 1. Oneshot with prompt submitted during waitForReadiness: skips duplicate deliverPrompt and carries sinceIso.
      let capturedPrompt: string | undefined;
      let capturedSinceIso: string | undefined;
      let deliverCalls = 0;
      const submittedTs = '2026-12-09T19:00:00.000Z';

      const started = await startColdCodexAgent(
        identity,
        {
          confirm: true,
          cwd: '/tmp',
          hostId: host.id,
          idempotencyKey: 'stdin-oneshot-1',
          initialPrompt: 'Reply with OK',
          mode: 'oneshot',
          oneshotArtifactDir: artifactDir,
          operatorReference: 'operator:stdin-test',
          workspace,
        },
        {
          deliverPrompt: () => {
            deliverCalls += 1;
            return Promise.resolve(true);
          },
          readOneshotOutput: ({ sinceIso }) => {
            capturedSinceIso = sinceIso;
            return Promise.resolve('OK');
          },
          spawnColdCodex: () => ({
            blockId: 'block:stdin-1',
            layerId: null,
            placement: 'detached',
            processGeneration: 'gen-stdin',
            processPid: 4400,
            windowId: null,
          }),
          waitForReadiness: (input) => {
            capturedPrompt = input.initialPrompt;
            input.onInitialPromptSubmitted?.(submittedTs);
            return Promise.resolve({
              initialPromptSubmittedAt: submittedTs,
              nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad899',
              source: 'hook_session_start',
            });
          },
        }
      );

      expect(started.isOk()).toBe(true);
      const receipt = started.unwrap();
      expect(capturedPrompt).toBe('Reply with OK');
      expect(capturedSinceIso).toBe(submittedTs);
      expect(receipt.readiness).toBe('ready');
      expect(receipt.firstMessageSent).toBe(true);
      expect(deliverCalls).toBe(0);
      expect(receipt.artifactPath).not.toBeNull();

      // 2. Timeout after prompt submission persists & replays firstMessageSent: true truthfully.
      const timedOut = await startColdCodexAgent(
        identity,
        {
          confirm: true,
          cwd: '/tmp',
          hostId: host.id,
          idempotencyKey: 'stdin-timeout-1',
          initialPrompt: 'Secret prompt',
          operatorReference: 'operator:stdin-timeout',
          workspace,
        },
        {
          spawnColdCodex: () => ({
            blockId: 'block:stdin-2',
            layerId: null,
            placement: 'detached',
            processGeneration: 'gen-stdin-2',
            processPid: 4401,
            windowId: null,
          }),
          waitForReadiness: (input) => {
            input.onInitialPromptSubmitted?.('2026-12-09T19:01:00.000Z');
            return Promise.resolve(null);
          },
        }
      );
      expect(timedOut.isOk()).toBe(true);
      expect(timedOut.unwrap().readiness).toBe('timed_out');
      expect(timedOut.unwrap().firstMessageSent).toBe(true);

      const replayed = await startColdCodexAgent(
        identity,
        {
          confirm: true,
          cwd: '/tmp',
          hostId: host.id,
          idempotencyKey: 'stdin-timeout-1',
          initialPrompt: 'Secret prompt',
          operatorReference: 'operator:stdin-timeout',
          workspace,
        },
        {
          spawnColdCodex: () => {
            throw new Error('replay must not respawn');
          },
          waitForReadiness: () => {
            throw new Error('replay must not re-wait');
          },
        }
      );
      expect(replayed.isOk()).toBe(true);
      expect(replayed.unwrap().created).toBe(false);
      expect(replayed.unwrap().readiness).toBe('timed_out');
      expect(replayed.unwrap().firstMessageSent).toBe(true);
    } finally {
      identity.close();
      rmSync(artifactDir, { force: true, recursive: true });
    }
  });

  test.skipIf(rexExecutable === null)(
    'isolated radio-test integration: inspectTerminalScreen reads live block output via terminal.format',
    async () => {
      if (rexExecutable === null) {
        return;
      }
      const tempDir = realpathSync(
        mkdtempSync(join(tmpdir(), 'dispatch-codex-start-rex-'))
      );
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'state');
      mkdirSync(stateDir, { recursive: true });
      const endpoint = `unix://${socketPath}`;
      const proc = Bun.spawn(
        [
          rexExecutable,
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
      const identity = openIdentityStore(':memory:').unwrap();
      try {
        const deadline = Date.now() + 5000;
        while (!existsSync(socketPath) && Date.now() < deadline) {
          await setTimeout(25);
        }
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
        const created = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          local res, err = rex.call("session.new_block", {
            session_id = rex.args.sid,
            flavor = "com.superlogical.terminal.shell",
            label = "radio-test-screen",
            options = {
              command = { "/bin/sh", "-c", "printf 'DISPATCH_SCREEN_MARKER_OK\\n'; sleep 30" },
              login = false,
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

        let screenText = '';
        const readDeadline = Date.now() + 4000;
        while (Date.now() < readDeadline) {
          const screen = inspectTerminalScreen(endpoint, created.block_id, {
            authorizedSessionId: workspace.sessionId,
            capabilities: discoverRexCapabilities(endpoint),
            expectedInstanceId: workspace.instanceId,
            maxBytes: 4096,
          });
          if (
            screen.isOk() &&
            screen.value.text.includes('DISPATCH_SCREEN_MARKER_OK')
          ) {
            screenText = screen.value.text;
            break;
          }
          await setTimeout(50);
        }
        expect(screenText).toContain('DISPATCH_SCREEN_MARKER_OK');
      } finally {
        identity.close();
        try {
          proc.kill('SIGTERM');
        } catch {
          // Already stopped.
        }
        await Promise.race([proc.exited, setTimeout(3000)]);
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    20_000
  );
});

describe('dispatch new codex --name', () => {
  test('a preview refuses a name that the start would refuse', () => {
    const preview = (name: string) =>
      Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, '../bin/cli.ts'),
          'new',
          'codex',
          '--name',
          name,
          '--dry-run',
        ],
        { env: { ...process.env, DISPATCH_NO_UPDATE_CHECK: '1' } }
      );
    const refused = preview('bad name');
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain('--name');
    expect(preview('branch-review').exitCode).toBe(0);
  });
});
