import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';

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
});
