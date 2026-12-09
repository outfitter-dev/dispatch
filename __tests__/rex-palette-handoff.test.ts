import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import * as Trails from '@ontrails/core';

import { registerAgent } from '../src/admin/store.js';
import {
  handoffAttentionToHuman,
  listAttentionHandoffs,
} from '../src/runtime/attention-handoff.js';
import type { RexBlockLifecycleClient } from '../src/runtime/rex-block-lifecycle.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import {
  bundledRexPaletteLuaPath,
  findRexPaletteAction,
  loadBundledRexPaletteLua,
  REX_PALETTE_ACTIONS,
  renderRexPaletteSnippet,
  validateRexPaletteLua,
} from '../src/runtime/rex-palette.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import {
  DEFAULT_DASHBOARD_LAYER_LABEL,
  toggleFloatingDashboard,
} from '../src/tui/floating-dashboard.js';

const REX_AVAILABLE = Bun.which('rex') !== null;

describe('Rex command palette actions and guarded attention handoff (DIS-151)', () => {
  test('bundled init.lua defines all 7 Rex-legal palette actions with rex.ui.pick/input and exec.session', () => {
    const source = loadBundledRexPaletteLua();
    const result = validateRexPaletteLua(source);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.hasUiPick).toBe(true);
    expect(result.hasUiInput).toBe(true);
    expect(result.hasExecSession).toBe(true);
    expect(result.hasExecFallback).toBe(true);
    expect(result.missingCatalogIds).toEqual([]);
    expect(REX_PALETTE_ACTIONS).toHaveLength(7);

    expect(
      findRexPaletteAction('dispatch.attention_queue')?.rexActionName
    ).toBe('dispatch_attention_queue');
    const snippet = renderRexPaletteSnippet({
      bindings: { 'dispatch.attention_queue': 'ctrl+shift+a' },
      paletteLuaPath: bundledRexPaletteLuaPath(),
      stationId: 'st_0123456789abcdefghjkmnpq',
    });
    expect(snippet).toContain('dofile(');
    expect(snippet).toContain(
      'rex.bind("ctrl+shift+a", "dispatch_attention_queue")'
    );
  });

  test('handoffAttentionToHuman enforces confirmation, decouples single-shot client.perform without retries, and writes audit row', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      let createdSession = false;
      const workspace = ensureRexWorkspace(
        identity,
        {
          name: 'local',
          server: 'unix:///tmp/mock-rex.sock',
          sessionLabel: 'radio-test',
        },
        {
          create: () => {
            createdSession = true;
            return {
              id: 'session:main',
              starterBlockId: 'block:starter',
              starterWindowId: 'window:starter',
            };
          },
          instance: () => 'inst-handoff-1',
          sessions: () =>
            createdSession ? [{ id: 'session:main', label: 'radio-test' }] : [],
        }
      ).unwrap();

      // Rejects unconfirmed request.
      const unconfirmed = handoffAttentionToHuman(identity, {
        blockId: 'block:worker-1',
        confirm: false,
        reason: 'Needs operator approval',
        requestedBy: 'orchestrator-1',
        stationId: workspace.stationId,
      });
      expect(unconfirmed.isErr()).toBe(true);

      let attachCalls = 0;
      let focusCalls = 0;
      const mockClient: RexBlockLifecycleClient = {
        attach: (req) => {
          attachCalls += 1;
          expect(req.mode).toBe('float');
          expect(req.layerState).toBe('normal');
          return Trails.Result.ok({
            action: 'floated',
            blockId: req.blockId,
            layerId: 'layer:float-1',
            layerState: 'normal',
            sessionId: 'session:transferred',
            windowId: 'window:starter',
          });
        },
        detach: () => {
          throw new Error('unexpected detach');
        },
        focus: (req) => {
          focusCalls += 1;
          expect(req.surfaceClient?.action).toBe('session.select');
          expect(req.surfaceClient?.clientId).toBe('client:studio-mac');
          return Trails.Result.ok({
            blockId: req.blockId,
            clientSurface: {
              action: 'session.select',
              attempted: true,
              clientId: 'client:studio-mac',
              performedBy: null,
              retried: false,
              status: 'timed_out',
            },
            layerId: 'layer:float-1',
            restoredLayer: true,
            sessionId: 'session:transferred',
            windowId: 'window:starter',
          });
        },
        surfaceClient: () => ({
          action: 'session.select',
          attempted: false,
          clientId: null,
          performedBy: null,
          retried: false,
          status: 'skipped',
        }),
      };

      const receipt = handoffAttentionToHuman(
        identity,
        {
          blockId: 'block:worker-1',
          clientId: 'client:studio-mac',
          confirm: true,
          reason: 'Worker needs database migration approval',
          requestedBy: 'orchestrator-codex',
          stationId: workspace.stationId,
        },
        {
          authorizedBlockIds: new Set(['block:worker-1']),
          client: mockClient,
        }
      ).unwrap();

      // Single-shot: never retried even when client.perform timed out.
      expect(attachCalls).toBe(1);
      expect(focusCalls).toBe(1);
      expect(receipt.attachedAction).toBe('floated');
      expect(receipt.sessionId).toBe('session:transferred');
      expect(receipt.clientSurface.status).toBe('timed_out');
      expect(receipt.clientSurface.retried).toBe(false);

      const audits = listAttentionHandoffs(identity, workspace.stationId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        blockId: 'block:worker-1',
        clientAction: 'session.select',
        clientId: 'client:studio-mac',
        clientSurfaceStatus: 'timed_out',
        reason: 'Worker needs database migration approval',
        requestedBy: 'orchestrator-codex',
        sessionId: 'session:transferred',
      });
    } finally {
      identity.close();
    }
  });

  test.skipIf(!REX_AVAILABLE)(
    'isolated radio-test integration: Rex 1.0.1 loads fixtures/rex-palette/init.lua cleanly and executes live guarded handoff',
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-palette-live-'));
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'rex-state');
      const endpoint = `unix://${socketPath}`;
      const paletteLuaPath = bundledRexPaletteLuaPath();
      const proc = Bun.spawn(
        [
          'rex',
          'server',
          'run',
          '--listen',
          endpoint,
          '--state-dir',
          stateDir,
          '--restore=false',
          '--config',
          paletteLuaPath,
        ],
        { stderr: 'pipe', stdout: 'ignore' }
      );
      const identity = openIdentityStore(':memory:').unwrap();

      try {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (await Bun.file(socketPath).exists()) {
            break;
          }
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

        // Spawn a detached worker block in radio-test.
        const invoke = createRexInvoker(endpoint);
        const created = invoke([
          'do',
          '-e',
          `
          rex.call("session.attach", { session_id = rex.args.sid })
          local res, err = rex.call("session.new_block", {
            session_id = rex.args.sid,
            flavor = "com.superlogical.terminal.shell",
            label = "radio-test-handoff-worker",
            options = {
              command = { "/bin/sh", "-c", "sleep 30" },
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

        const receipt = handoffAttentionToHuman(
          identity,
          {
            blockId: created.block_id,
            confirm: true,
            reason: 'Operator review requested in radio-test',
            requestedBy: 'orchestrator-test',
            stationId: workspace.stationId,
          },
          { authorizedBlockIds: new Set([created.block_id]) }
        ).unwrap();

        expect(receipt.blockId).toBe(created.block_id);
        expect(receipt.sessionId).toBe(workspace.sessionId);
        expect(receipt.attachedAction).toBe('floated');
        expect(receipt.clientSurface.retried).toBe(false);
        expect(['skipped', 'unavailable', 'performed']).toContain(
          receipt.clientSurface.status
        );

        const audits = listAttentionHandoffs(identity, workspace.stationId);
        expect(audits).toHaveLength(1);
        expect(audits[0]?.blockId).toBe(created.block_id);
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

  test('palette Lua enforces exact CLI flags, distinct attention_label, DISPATCH_NEXT_DB propagation, runtimeBinding lookup, and explicit actor_id', () => {
    const source = loadBundledRexPaletteLua();
    // 1. Spawn uses --initial-prompt, --confirm, --idempotency-key, --operator-reference, --station-id (not --provider/--task).
    expect(source).toContain('"--initial-prompt"');
    expect(source).toContain('"--idempotency-key"');
    expect(source).toContain('"--operator-reference"');
    expect(source).not.toContain('"--provider"');
    expect(source).not.toContain('"--task"');
    // 2. Stop uses exact runtime.agent.stop identifiers + --arm-at-turn-end (not --target/--mode).
    expect(source).toContain('"--conversation-id"');
    expect(source).toContain('"--expected-instance-id"');
    expect(source).toContain('"--expected-session-id"');
    expect(source).toContain('"--expected-block-id"');
    expect(source).toContain('"--expected-process-pid"');
    expect(source).toContain('"--expected-process-generation"');
    expect(source).toContain('"--arm-at-turn-end"');
    expect(source).not.toContain('"--target"');
    expect(source).not.toContain('"--mode"');
    // 3. Message requires explicit actor_id.
    expect(source).toContain(
      'dispatch.message requires an explicit sender actor_id'
    );
    // 4. Distinct default attention queue layer label.
    expect(source).toContain('"dispatch-attention-queue"');
    // 5. Propagates db_path as DISPATCH_NEXT_DB via /usr/bin/env.
    expect(source).toContain('"/usr/bin/env"');
    expect(source).toContain('"DISPATCH_NEXT_DB=" .. cfg.db_path');
    // 6. Reads agent.runtimeBinding.rexBlockId.
    expect(source).toContain('agent.runtimeBinding');
    expect(source).toContain('binding.rexBlockId');
  });

  test.skipIf(!REX_AVAILABLE)(
    'isolated radio-test integration: palette propagates custom db_path, enforces sender actor_id, and opens distinct Attention Queue layer alongside Overview',
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-palette-reg-'));
      const dbPath = join(tempDir, 'custom-dispatch.sqlite');
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'rex-state');
      const endpoint = `unix://${socketPath}`;
      const repoDir = fileURLToPath(new URL('..', import.meta.url));
      const identity = openIdentityStore(dbPath).unwrap();
      let proc: ReturnType<typeof Bun.spawn> | null = null;

      try {
        const station = identity
          .ensureStation({ name: 'palette-reg-st' })
          .unwrap();
        const sender = registerAgent(identity, {
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad301',
          profileKey: 'default',
          provider: 'codex',
          stationId: station.id,
        }).unwrap();
        const recipient = registerAgent(identity, {
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad302',
          profileKey: 'default',
          provider: 'claude',
          stationId: station.id,
        }).unwrap();
        const inbox = createInboxStore(identity).unwrap();

        const configPath = join(tempDir, 'init.lua');
        writeFileSync(
          configPath,
          renderRexPaletteSnippet({
            bunBin: process.execPath,
            dbPath,
            paletteLuaPath: bundledRexPaletteLuaPath(),
            repoDir,
            server: endpoint,
            stationId: station.id,
          }),
          'utf-8'
        );

        // Verify Rex accepts the configured palette Lua with zero config errors.
        const check = Bun.spawnSync(['rex', 'config', 'check', configPath], {
          stderr: 'pipe',
          stdout: 'pipe',
        });
        expect(check.exitCode).toBe(0);

        proc = Bun.spawn(
          [
            'rex',
            'server',
            'run',
            '--listen',
            endpoint,
            '--state-dir',
            stateDir,
            '--restore=false',
            '--config',
            configPath,
          ],
          { stderr: 'pipe', stdout: 'ignore' }
        );
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (await Bun.file(socketPath).exists()) {
            break;
          }
          await setTimeout(25);
        }

        const workspace = ensureRexWorkspace(
          identity,
          {
            name: 'palette-reg-st',
            server: endpoint,
            sessionLabel: 'radio-test',
          },
          createRexWorkspaceClient(endpoint)
        ).unwrap();

        // 1. Open standard floating Overview (`dispatch-dashboard`) first.
        const overviewLayer = toggleFloatingDashboard({
          dbPath,
          label: DEFAULT_DASHBOARD_LAYER_LABEL,
          server: endpoint,
          sessionId: workspace.sessionId,
          stationId: station.id,
          view: 'overview',
        }).unwrap();
        expect(overviewLayer.action).toBe('created');

        // 2. Invoke `dispatch_attention_queue` via Rex — must create a DISTINCT floating layer!
        const attnRun = Bun.spawnSync(
          [
            'rex',
            'do',
            '--server',
            endpoint,
            'dispatch_attention_queue',
            `session_id=${workspace.sessionId}`,
            `server=${endpoint}`,
            '--json',
          ],
          { stderr: 'pipe', stdout: 'pipe' }
        );
        expect(attnRun.exitCode).toBe(0);
        const attnResult = JSON.parse(attnRun.stdout.toString('utf-8')) as {
          catalog_id: string;
          parsed?: { action: string; blockId: string; layerId: string };
        };
        expect(attnResult.catalog_id).toBe('dispatch.attention_queue');
        expect(attnResult.parsed?.action).toBe('created');
        expect(attnResult.parsed?.layerId).not.toBe(overviewLayer.layerId);
        expect(attnResult.parsed?.blockId).not.toBe(overviewLayer.blockId);

        // 3. `dispatch_message` without actor_id fails clearly before prompting.
        const msgNoActor = Bun.spawnSync(
          [
            'rex',
            'do',
            '--server',
            endpoint,
            'dispatch_message',
            `recipient=${recipient.canonicalConversationId}`,
            'body=Should fail without sender',
          ],
          { stderr: 'pipe', stdout: 'pipe' }
        );
        expect(msgNoActor.exitCode).not.toBe(0);
        expect(
          `${msgNoActor.stderr.toString('utf-8')}${msgNoActor.stdout.toString('utf-8')}`
        ).toContain('actor_id');

        // 4. `dispatch_message` with explicit actor_id routes to custom `db_path` (DISPATCH_NEXT_DB)!
        const msgWithActor = Bun.spawnSync(
          [
            'rex',
            'do',
            '--server',
            endpoint,
            'dispatch_message',
            `actor_id=${sender.canonicalConversationId}`,
            `recipient=${recipient.canonicalConversationId}`,
            'body=Hello from palette custom db',
            '--json',
          ],
          { stderr: 'pipe', stdout: 'pipe' }
        );
        expect(msgWithActor.exitCode).toBe(0);
        const delivered = inbox
          .listInbox(recipient.canonicalConversationId)
          .unwrap();
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.senderActorId).toBe(
          sender.canonicalConversationId
        );
        expect(delivered[0]?.body).toBe('Hello from palette custom db');
      } finally {
        identity.close();
        if (proc !== null) {
          try {
            proc.kill('SIGTERM');
          } catch {
            // Already stopped.
          }
          await Promise.race([proc.exited, setTimeout(3000)]);
        }
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    25_000
  );
});
