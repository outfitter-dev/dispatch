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
import { fileURLToPath } from 'node:url';

import * as Trails from '@ontrails/core';
import { createTestApp } from 'tui';

import { registerAgent } from '../src/admin/store.js';
import { createRexActivityClient } from '../src/runtime/rex-activity-client.js';
import { createRexBlockLifecycleClient } from '../src/runtime/rex-block-lifecycle.js';
import type { RexBlockLifecycleClient } from '../src/runtime/rex-block-lifecycle.js';
import {
  createRexInvoker,
  createRexWorkspaceClient,
} from '../src/runtime/rex-client.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import {
  buildAttentionDeliveryKey,
  computeAttentionDigest,
  createAttentionQueueStore,
  resolveAttentionItem,
} from '../src/tui/attention-queue.js';
import type { AttentionDeliveryPayload } from '../src/tui/attention-queue.js';
import {
  dashboardStateToOsc7501Children,
  parseDashboardKey,
} from '../src/tui/dashboard-state.js';
import type { DashboardAgentInput } from '../src/tui/dashboard-state.js';
import { createDashboardDataSource } from '../src/tui/data-source.js';
import { createDashboardViewOptions } from '../src/tui/renderer.js';
import { createDashboardSession } from '../src/tui/runner.js';

const rexExecutable = Bun.which('rex');

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 8000,
  intervalMs = 40
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await setTimeout(intervalMs);
  }
  throw new Error(`Timed out waiting after ${String(timeoutMs)}ms`);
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

const sampleAgent = (
  overrides: Partial<DashboardAgentInput> &
    Pick<DashboardAgentInput, 'id' | 'label'>
): DashboardAgentInput => ({
  attention: null,
  bindingGeneration: 1,
  blockId: null,
  completionSeq: 0,
  cwd: '/tmp/workspace',
  logs: [],
  messageTexts: [],
  origin: 'managed',
  progress: null,
  provider: 'codex',
  sessionId: 'session:radio-test',
  state: 'idle',
  updatedAt: '2026-12-09T01:00:00.000Z',
  windowId: 'window:starter',
  ...overrides,
});

describe('Attention Queue SQLite store, digest pinning, and delivery guarantees', () => {
  test('sorts pending items by urgency/impact (approval -> question -> completion, impact DESC, oldest createdAt) without modifying schema_migrations', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const db = identity.databaseConnection();
      const migrationsBefore = db
        .query<{ version: number }, []>(
          'SELECT version FROM schema_migrations ORDER BY version ASC'
        )
        .all()
        .map((row) => row.version);

      const queue = createAttentionQueueStore(identity);

      const migrationsAfter = db
        .query<{ version: number }, []>(
          'SELECT version FROM schema_migrations ORDER BY version ASC'
        )
        .all()
        .map((row) => row.version);
      expect(migrationsAfter).toEqual(migrationsBefore);

      queue.enqueue({
        agentId: 'ag-comp-1',
        agentLabel: 'finisher',
        createdAt: '2026-12-09T01:00:01.000Z',
        id: 'att-comp-high',
        impact: 90,
        kind: 'completion',
        provider: 'codex',
        summary: 'Proposed completion ready',
      });
      queue.enqueue({
        agentId: 'ag-q-low',
        agentLabel: 'asker-low',
        choices: ['Option A', 'Option B'],
        createdAt: '2026-12-09T01:00:00.000Z',
        id: 'att-q-low',
        impact: 10,
        kind: 'question',
        provider: 'claude',
        summary: 'Pick formatting style',
      });
      queue.enqueue({
        agentId: 'ag-q-high',
        agentLabel: 'asker-high',
        choices: ['Deploy', 'Hold'],
        createdAt: '2026-12-09T01:00:05.000Z',
        id: 'att-q-high',
        impact: 80,
        kind: 'question',
        provider: 'claude',
        summary: 'Confirm migration target',
      });
      queue.enqueue({
        agentId: 'ag-app-newer',
        agentLabel: 'runner-newer',
        createdAt: '2026-12-09T01:00:10.000Z',
        id: 'att-app-newer',
        impact: 50,
        kind: 'approval',
        provider: 'claude',
        summary: 'Run git push --force',
      });
      queue.enqueue({
        agentId: 'ag-app-older',
        agentLabel: 'runner-older',
        createdAt: '2026-12-09T01:00:02.000Z',
        id: 'att-app-older',
        impact: 50,
        kind: 'approval',
        provider: 'codex',
        summary: 'Run rm -rf dist/',
      });
      queue.enqueue({
        agentId: 'ag-app-crit',
        agentLabel: 'runner-crit',
        createdAt: '2026-12-09T01:00:20.000Z',
        id: 'att-app-crit',
        impact: 100,
        kind: 'approval',
        provider: 'antigravity',
        summary: 'Apply production schema change',
      });

      const pending = queue.listPending();
      expect(pending.map((item) => item.id)).toEqual([
        'att-app-crit',
        'att-app-older',
        'att-app-newer',
        'att-q-high',
        'att-q-low',
        'att-comp-high',
      ]);
    } finally {
      identity.close();
    }
  });

  test('enforces deterministic SHA-256 digest pinning on approvals and refuses stale scope until re-confirmed', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const deliveries: AttentionDeliveryPayload[] = [];
      const queue = createAttentionQueueStore(identity, {
        deliver: (payload) => {
          deliveries.push(payload);
          return { messageId: `msg_${String(deliveries.length)}`, ok: true };
        },
        getCurrentGeneration: () => 2,
      });

      const digestA = computeAttentionDigest({
        choices: [],
        context: 'Command: bun test __tests__/attention-queue.test.ts',
        kind: 'approval',
        summary: 'Run targeted unit tests',
        targetGeneration: 2,
      });
      const digestB = computeAttentionDigest({
        choices: [],
        context: 'Command: bun test __tests__/attention-queue.test.ts',
        kind: 'approval',
        summary: 'Run targeted unit tests',
        targetGeneration: 2,
      });
      expect(digestA).toBe(digestB);
      expect(digestA).toMatch(/^[0-9a-f]{64}$/);

      const item = queue.enqueue({
        agentId: 'conv-worker-1',
        agentLabel: 'claude-1',
        context: 'Command: bun test __tests__/attention-queue.test.ts',
        id: 'att-pin-1',
        kind: 'approval',
        provider: 'claude',
        summary: 'Run targeted unit tests',
        targetGeneration: 2,
      });
      expect(item.contentDigest).toBe(digestA);
      expect(item.requiresDigestPin).toBe(true);

      // Missing expectedDigest is refused for approvals.
      const missingDigest = resolveAttentionItem(queue, {
        action: { type: 'approve' },
        itemId: item.id,
      });
      expect(missingDigest.ok).toBe(false);
      if (!missingDigest.ok) {
        expect(missingDigest.reason).toBe('stale_digest');
      }
      expect(deliveries).toHaveLength(0);

      // Worker mutates the command/context before human confirms -> digest changes!
      const updated = queue.update({
        context: 'Command: rm -rf /tmp/staging && deploy --prod',
        itemId: item.id,
        summary: 'Wipe staging and deploy',
      });
      if (updated === null) {
        throw new Error('Expected pending item update to succeed');
      }
      expect(updated.contentDigest).not.toBe(digestA);

      // Approving with the old previewed digest MUST fail with stale_digest and return refreshed item.
      const stale = resolveAttentionItem(queue, {
        action: { type: 'approve' },
        expectedDigest: digestA,
        itemId: item.id,
      });
      expect(stale.ok).toBe(false);
      if (!stale.ok && stale.reason === 'stale_digest') {
        expect(stale.expectedDigest).toBe(digestA);
        expect(stale.currentDigest).toBe(updated.contentDigest);
        expect(stale.item.summary).toBe('Wipe staging and deploy');
      } else {
        throw new Error('Expected stale_digest conflict');
      }
      expect(deliveries).toHaveLength(0);
      expect(queue.getItem(item.id)?.status).toBe('pending');

      // Re-confirming with the refreshed digest succeeds and delivers once.
      const confirmed = resolveAttentionItem(queue, {
        action: { type: 'approve' },
        expectedDigest: updated.contentDigest,
        itemId: item.id,
      });
      expect(confirmed.ok).toBe(true);
      if (confirmed.ok) {
        expect(confirmed.delivered).toBe(true);
        expect(confirmed.deliveryIdempotencyKey).toBe(
          buildAttentionDeliveryKey(item.id, 2)
        );
        expect(confirmed.resolution.pinnedDigest).toBe(updated.contentDigest);
        expect(confirmed.resolution.resolutionType).toBe('approved');
      }
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.idempotencyKey).toBe(
        'attention-resolve:att-pin-1:gen:2'
      );
    } finally {
      identity.close();
    }
  });

  test('fails closed on worker binding generation change and prevents double delivery via InboxStore', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const station = identity.ensureStation({ name: 'local' }).unwrap();
      const operator = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad900',
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      const worker = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad901',
        profileKey: 'default',
        provider: 'claude',
        stationId: station.id,
      }).unwrap();

      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: worker.canonicalConversationId,
          expectedGeneration: 0,
          nativeConversationId: worker.nativeSessionId,
          profileKey: 'default',
          provider: 'claude',
          rexBlockId: 'block:worker-gen',
          rexSessionId: 'session:radio-test',
          stationId: station.id,
        })
        .unwrap();

      const inbox = createInboxStore(identity).unwrap();
      const queue = createAttentionQueueStore(identity, {
        inboxStore: inbox,
        operatorActorId: operator.canonicalConversationId,
      });

      const gen1Item = queue.enqueue({
        agentId: worker.canonicalConversationId,
        agentLabel: 'claude-gen',
        choices: ['Use Bun', 'Use Node'],
        context: 'Choose runtime for benchmark script',
        id: 'att-gen-1',
        kind: 'question',
        provider: 'claude',
        stationId: station.id,
        summary: 'Which runtime?',
      });
      // Automatically captured binding generation 1 from IdentityStore.
      expect(gen1Item.targetGeneration).toBe(1);

      // Renew worker binding to generation 2 before resolving gen-1 item.
      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: worker.canonicalConversationId,
          expectedGeneration: 1,
          nativeConversationId: worker.nativeSessionId,
          profileKey: 'default',
          provider: 'claude',
          renewGeneration: true,
          rexBlockId: 'block:worker-gen-2',
          rexSessionId: 'session:radio-test',
          stationId: station.id,
        })
        .unwrap();

      const staleGen = queue.resolve({
        action: { choiceIndex: 1, type: 'answer' },
        expectedDigest: gen1Item.contentDigest,
        itemId: gen1Item.id,
      });
      expect(staleGen.ok).toBe(false);
      if (!staleGen.ok && staleGen.reason === 'generation_mismatch') {
        expect(staleGen.expectedGeneration).toBe(1);
        expect(staleGen.actualGeneration).toBe(2);
      } else {
        throw new Error('Expected generation_mismatch failure');
      }
      expect(
        inbox.listInbox(worker.canonicalConversationId).unwrap()
      ).toHaveLength(0);

      // Enqueue a fresh item pinned to current generation 2 and resolve it once.
      const gen2Item = queue.enqueue({
        agentId: worker.canonicalConversationId,
        agentLabel: 'claude-gen',
        choices: ['Use Bun', 'Use Node'],
        context: 'Choose runtime for benchmark script (gen 2)',
        id: 'att-gen-2',
        kind: 'question',
        provider: 'claude',
        stationId: station.id,
        summary: 'Which runtime?',
      });
      expect(gen2Item.targetGeneration).toBe(2);

      const resolved = queue.resolve({
        action: { choiceIndex: 1, type: 'answer' },
        expectedDigest: gen2Item.contentDigest,
        itemId: gen2Item.id,
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.delivered).toBe(true);
        expect(resolved.deliveryIdempotencyKey).toBe(
          'attention-resolve:att-gen-2:gen:2'
        );
        expect(resolved.resolution.choiceIndex).toBe(1);
        expect(resolved.resolution.choiceValue).toBe('Use Bun');
      }

      const deliveredMessages = inbox
        .listInbox(worker.canonicalConversationId)
        .unwrap();
      expect(deliveredMessages).toHaveLength(1);
      expect(deliveredMessages[0]?.idempotencyKey).toBe(
        'attention-resolve:att-gen-2:gen:2'
      );
      expect(deliveredMessages[0]?.body).toContain('Use Bun');

      // Second resolve attempt fails cleanly with already_resolved — zero double delivery!
      const duplicate = queue.resolve({
        action: { choiceIndex: 1, type: 'answer' },
        expectedDigest: gen2Item.contentDigest,
        itemId: gen2Item.id,
      });
      expect(duplicate.ok).toBe(false);
      if (!duplicate.ok) {
        expect(duplicate.reason).toBe('already_resolved');
      }
      expect(
        inbox.listInbox(worker.canonicalConversationId).unwrap()
      ).toHaveLength(1);
    } finally {
      identity.close();
    }
  });

  test('keeps agent-proposed completions distinct from delivery ACK facts until human one-key confirmation', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const station = identity.ensureStation({ name: 'local' }).unwrap();
      const operator = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad910',
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      const worker = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad911',
        profileKey: 'default',
        provider: 'claude',
        stationId: station.id,
      }).unwrap();

      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: worker.canonicalConversationId,
          expectedGeneration: 0,
          nativeConversationId: worker.nativeSessionId,
          profileKey: 'default',
          provider: 'claude',
          rexBlockId: 'block:comp-1',
          rexSessionId: 'session:radio-test',
          stationId: station.id,
        })
        .unwrap();

      const inbox = createInboxStore(identity).unwrap();
      const taskMsg = inbox
        .send({
          body: 'Implement DIS-150',
          idempotencyKey: 'task-msg-1',
          recipientReference: worker.canonicalConversationId,
          senderActorId: operator.canonicalConversationId,
          stationId: station.id,
        })
        .unwrap();

      // Worker explicitly ACKs receiving the task message.
      const ackFact = inbox
        .acknowledge({
          messageId: taskMsg.id,
          provenance: { kind: 'native_tool', reference: 'ack-ref-1' },
          recipientActorId: worker.canonicalConversationId,
        })
        .unwrap();
      expect(ackFact.factType).toBe('ack');

      const queue = createAttentionQueueStore(identity, {
        inboxStore: inbox,
        operatorActorId: operator.canonicalConversationId,
      });

      const completionItem = queue.enqueue({
        agentId: worker.canonicalConversationId,
        agentLabel: 'claude-comp',
        context: 'All tests green; ready for operator completion sign-off.',
        id: 'att-comp-1',
        kind: 'completion',
        provider: 'claude',
        sourceMessageId: taskMsg.id,
        stationId: station.id,
        summary: 'Proposed completion: DIS-150 implemented',
      });

      // ACK fact exists, yet completion is NOT confirmed until human confirms.
      expect(queue.listPending().map((item) => item.id)).toEqual([
        completionItem.id,
      ]);
      expect(queue.listResolutions(completionItem.id)).toHaveLength(0);

      // Trying to approve a completion with 'approve' is rejected.
      const wrongAction = queue.resolve({
        action: { type: 'approve' },
        expectedDigest: completionItem.contentDigest,
        itemId: completionItem.id,
      });
      expect(wrongAction.ok).toBe(false);
      if (!wrongAction.ok) {
        expect(wrongAction.reason).toBe('invalid_action');
      }

      // Human confirms completion with one-key 'confirm'.
      const confirmed = queue.resolve({
        action: { type: 'confirm' },
        expectedDigest: completionItem.contentDigest,
        itemId: completionItem.id,
      });
      expect(confirmed.ok).toBe(true);
      if (confirmed.ok) {
        expect(confirmed.resolution.resolutionType).toBe(
          'completion_confirmed'
        );
        expect(confirmed.resolution.itemKind).toBe('completion');
      }

      // Verify inbox_message_facts on taskMsg was NOT mutated!
      const factsAfter = inbox.listFacts(taskMsg.id).unwrap();
      expect(factsAfter).toEqual([ackFact]);
    } finally {
      identity.close();
    }
  });
});

describe('Vercel tui SDK Attention Queue interactive triage', () => {
  test('opens via ! or t hotkey, handles stale-digest re-prompt, resolves approval/question/completion/skip with auto-advance, and clears blocked OSC 7501', () => {
    expect(parseDashboardKey('!')).toBe('toggle_attention');
    expect(parseDashboardKey('t')).toBe('toggle_attention');

    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const deliveries: AttentionDeliveryPayload[] = [];
      const queue = createAttentionQueueStore(identity, {
        deliver: (payload) => {
          deliveries.push(payload);
          return { messageId: `del_${String(deliveries.length)}`, ok: true };
        },
        getCurrentGeneration: () => 1,
      });

      const approvalItem = queue.enqueue({
        agentId: 'conv-approve',
        agentLabel: 'claude-approver',
        blockId: 'block:approver',
        context: 'Command: bun run build\nScope: packages/tui',
        createdAt: '2026-12-09T01:01:00.000Z',
        id: 'att-ui-approval',
        impact: 90,
        kind: 'approval',
        provider: 'claude',
        summary: 'Approve build command',
        targetGeneration: 1,
      });
      const questionItem = queue.enqueue({
        agentId: 'conv-question',
        agentLabel: 'codex-asker',
        blockId: 'block:asker',
        choices: ['Keep SQLite STRICT', 'Use JSON file'],
        context: 'Need storage backend confirmation for queue.',
        createdAt: '2026-12-09T01:01:05.000Z',
        id: 'att-ui-question',
        impact: 50,
        kind: 'question',
        provider: 'codex',
        summary: 'Choose storage backend',
        targetGeneration: 1,
      });
      const completionItem = queue.enqueue({
        agentId: 'conv-complete',
        agentLabel: 'agy-finisher',
        blockId: 'block:finisher',
        context: 'Diff: +240/-12 lines; tests pass.',
        createdAt: '2026-12-09T01:01:10.000Z',
        id: 'att-ui-completion',
        impact: 20,
        kind: 'completion',
        provider: 'antigravity',
        summary: 'Proposed completion: triage UI ready',
        targetGeneration: 1,
      });
      queue.enqueue({
        agentId: 'conv-skip',
        agentLabel: 'codex-later',
        blockId: 'block:later',
        context: 'Optional follow-up summary.',
        createdAt: '2026-12-09T01:01:15.000Z',
        id: 'att-ui-skip',
        impact: 5,
        kind: 'completion',
        provider: 'codex',
        summary: 'Optional docs polish completion',
        targetGeneration: 1,
      });

      const agents: DashboardAgentInput[] = [
        sampleAgent({
          attention: 'permission',
          blockId: 'block:approver',
          id: 'conv-approve',
          label: 'claude-approver',
          provider: 'claude',
          state: 'blocked',
        }),
        sampleAgent({
          attention: 'question',
          blockId: 'block:asker',
          id: 'conv-question',
          label: 'codex-asker',
          provider: 'codex',
          state: 'blocked',
        }),
        sampleAgent({
          blockId: 'block:finisher',
          completionSeq: 2,
          id: 'conv-complete',
          label: 'agy-finisher',
          provider: 'antigravity',
          state: 'done',
        }),
      ];

      const attachCalls: { blockId: string; mode: string }[] = [];
      const mockLifecycle: RexBlockLifecycleClient = {
        attach: (input) => {
          attachCalls.push({
            blockId: input.blockId,
            mode: input.mode ?? 'float',
          });
          return Trails.Result.ok({
            action: 'floated',
            blockId: input.blockId,
            layerId: 'layer:float-1',
            layerState: 'normal',
            sessionId: 'session:radio-test',
            windowId: 'window:starter',
          });
        },
        detach: () =>
          Trails.Result.err(new Trails.InternalError('unused in test')),
        focus: () =>
          Trails.Result.err(new Trails.InternalError('unused in test')),
        surfaceClient: () => ({
          action: null,
          attempted: false,
          clientId: null,
          performedBy: null,
          retried: false,
          status: 'skipped',
        }),
      };

      const oscChunks: string[] = [];
      const session = createDashboardSession({
        attentionQueue: queue,
        lifecycleClient: mockLifecycle,
        loadSnapshot: () => ({
          agents,
          refreshedAt: '2026-12-09T01:02:00.000Z',
          warning: null,
          workspace: null,
        }),
        oscOutput: {
          write: (chunk) => {
            oscChunks.push(chunk);
          },
        },
        server: 'unix:///tmp/rex.sock',
      });

      session.refresh();

      const viewOptions = createDashboardViewOptions({
        ...session.callbacks,
        onQuit: () => {
          // Handled by test.
        },
      });
      const app = createTestApp({
        ...viewOptions,
        columns: 118,
        rows: 26,
      });
      app.settle();

      // Overview shows Queue:4 badge.
      expect(app.screen().join('\n')).toContain('Dispatch Overview');
      expect(app.screen().join('\n')).toContain('Queue:4');

      // Press '!' to open Attention Queue.
      app.press('!');
      app.settle();
      expect(session.state().viewMode).toBe('attention');
      expect(session.state().selectedAttentionId).toBe(approvalItem.id);
      const queueScreen = app.screen().join('\n');
      expect(queueScreen).toContain('Attention Queue');
      expect(queueScreen).toContain('[APPROVAL]');
      expect(queueScreen).toContain('claude-approver');
      expect(queueScreen).toContain(
        `sha256:${approvalItem.contentDigest.slice(0, 16)}`
      );

      // Press 'f' to float-attach the asking worker directly from Attention Queue.
      app.press('f');
      app.settle();
      expect(attachCalls).toEqual([
        { blockId: 'block:approver', mode: 'float' },
      ]);

      // Worker mutates approval scope behind the scenes before user presses 'a'!
      const mutated = queue.update({
        context: 'Command: bun run build && rm -rf /tmp/cache',
        itemId: approvalItem.id,
        summary: 'Approve build + cache wipe',
      });
      expect(mutated).not.toBeNull();

      // Pressing 'a' with stale previewed digest refuses and renders stale-digest re-prompt banner!
      app.press('a');
      app.settle();
      expect(deliveries).toHaveLength(0);
      expect(session.state().selectedAttentionId).toBe(approvalItem.id);
      expect(session.state().attentionBanner?.kind).toBe('stale_digest');
      const staleScreen = app.screen().join('\n');
      expect(staleScreen).toContain('SCOPE CHANGED');
      expect(staleScreen).toContain('Approve build + cache wipe');
      expect(staleScreen).toContain(
        `sha256:${(mutated?.contentDigest ?? '').slice(0, 16)}`
      );

      // Press 'a' again to explicitly approve refreshed digest -> succeeds, clears blocked OSC 7501, auto-advances to question!
      oscChunks.length = 0;
      app.press('a');
      app.settle();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.action).toBe('approve');
      expect(session.state().selectedAttentionId).toBe(questionItem.id);
      expect(session.state().attentionBanner).toBeNull();
      const approverAfter = session
        .state()
        .orderedAgents.find((agent) => agent.id === 'conv-approve');
      expect(approverAfter?.state).toBe('working');
      expect(oscChunks.join('')).toContain(
        '\u001B]7501;id=conv-approve:state=working'
      );

      // Press '2' to answer choice 2 on the question -> delivers once, clears blocked OSC 7501, auto-advances to completion!
      oscChunks.length = 0;
      app.press('2');
      app.settle();
      expect(deliveries).toHaveLength(2);
      expect(deliveries[1]?.choiceIndex).toBe(2);
      expect(deliveries[1]?.choiceValue).toBe('Use JSON file');
      expect(session.state().selectedAttentionId).toBe(completionItem.id);
      expect(oscChunks.join('')).toContain(
        '\u001B]7501;id=conv-question:state=working'
      );

      // Press 'c' to confirm agent-proposed completion -> records completion_confirmed, marks completion seen, auto-advances to skip item!
      app.press('c');
      app.settle();
      expect(deliveries).toHaveLength(3);
      expect(deliveries[2]?.resolutionType).toBe('completion_confirmed');
      expect(session.state().selectedAttentionId).toBe('att-ui-skip');
      expect(session.state().lastSeenCompletionSeq['conv-complete']).toBe(2);

      // Press 's' to skip remaining item -> queue becomes clear without delivering!
      app.press('s');
      app.settle();
      expect(deliveries).toHaveLength(3);
      expect(session.state().attentionItems).toHaveLength(0);
      expect(session.state().selectedAttentionId).toBeNull();
      expect(app.screen().join('\n')).toContain('Attention Queue clear');

      // Press 'Esc' to return to Overview, then 't' to toggle back to Attention Queue.
      app.press('escape');
      app.settle();
      expect(session.state().viewMode).toBe('overview');
      expect(app.screen().join('\n')).toContain('Dispatch Overview');

      app.press('t');
      app.settle();
      expect(session.state().viewMode).toBe('attention');

      app.press('t');
      app.settle();
      expect(session.state().viewMode).toBe('overview');

      expect(
        dashboardStateToOsc7501Children(session.state()).every(
          (child) => child.state !== 'blocked'
        )
      ).toBe(true);
    } finally {
      identity.close();
    }
  });
});

describe('Isolated radio-test Rex Attention Queue integration', () => {
  test.skipIf(rexExecutable === null)(
    'spawns 2+ concurrent waiting agents emitting blocked OSC 7501 in radio-test, attaches live float on f, and resolves each once clearing blocked status',
    async () => {
      if (rexExecutable === null) {
        return;
      }
      const tempDir = realpathSync(
        mkdtempSync(join(tmpdir(), 'dispatch-rex-attention-'))
      );
      const socketPath = join(tempDir, 'rex.sock');
      const stateDir = join(tempDir, 'state');
      const dbPath = join(tempDir, 'dispatch.db');
      mkdirSync(stateDir, { recursive: true });
      const endpoint = `unix://${socketPath}`;
      const server = await startIsolatedRexServer(
        rexExecutable,
        socketPath,
        stateDir
      );
      const identity = openIdentityStore(dbPath).unwrap();
      let dataSource: ReturnType<typeof createDashboardDataSource> | null =
        null;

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
        const spawnBlockedWorker = (
          label: string,
          appName: string,
          kind: 'permission' | 'question'
        ): string => {
          const workerScript = `process.stdout.write("\\x1b]7501;state=blocked:kind=${kind}:app=${appName}\\x1b\\\\"); setInterval(() => {}, 60000);`;
          const res = invoke([
            'do',
            '-e',
            `
            rex.call("session.attach", { session_id = rex.args.sid })
            local created, err = rex.call("session.new_window", {
              session_id = rex.args.sid,
              label = rex.args.label,
              layout = {
                block = {
                  flavor = "com.superlogical.terminal.shell",
                  options = {
                    command = { rex.args.bun, "-e", rex.args.script },
                    shell = "none",
                    exit = { on_completion = false },
                  },
                },
              },
            })
            if err then error(tostring(err)) end
            local view = rex.call("session.view", { session_id = rex.args.sid })
            for _, win in ipairs(view.windows or {}) do
              if win.window_id == created.window_id then
                for _, layer in ipairs(win.layers or {}) do
                  for _, blk in ipairs(layer.blocks or {}) do
                    return { block_id = blk.block_id }
                  end
                end
              end
            end
            error("created window had no block")
            `,
            '--args',
            JSON.stringify({
              bun: process.execPath,
              label,
              script: workerScript,
              sid: workspace.sessionId,
            }),
            '--json',
          ]) as { block_id: string };
          return res.block_id;
        };

        const worker1BlockId = spawnBlockedWorker(
          'radio-test-approver',
          'claude',
          'permission'
        );
        const worker2BlockId = spawnBlockedWorker(
          'radio-test-asker',
          'codex',
          'question'
        );

        // Wait until live Rex activity reports BOTH detached blocks as blocked!
        const activityClient = createRexActivityClient(workspace);
        await waitFor(
          () => {
            const snap = activityClient.activity();
            if (snap === null) {
              return false;
            }
            const row1 = snap.agents.find(
              (row) => row.blockId === worker1BlockId
            );
            const row2 = snap.agents.find(
              (row) => row.blockId === worker2BlockId
            );
            return (
              row1?.state === 'blocked' &&
              row1.attention === 'permission' &&
              row2?.state === 'blocked' &&
              row2.attention === 'question'
            );
          },
          10_000,
          100
        );

        // Register operator + both waiting agents in IdentityStore and bind their live Rex blocks at generation 1.
        const operator = registerAgent(identity, {
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad950',
          profileKey: 'default',
          provider: 'codex',
          stationId: workspace.stationId,
        }).unwrap();
        const worker1 = registerAgent(identity, {
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad951',
          profileKey: 'default',
          provider: 'claude',
          stationId: workspace.stationId,
        }).unwrap();
        const worker2 = registerAgent(identity, {
          nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad952',
          profileKey: 'default',
          provider: 'codex',
          stationId: workspace.stationId,
        }).unwrap();

        identity
          .bindRuntime({
            authority: 'manage',
            conversationId: worker1.canonicalConversationId,
            expectedGeneration: 0,
            nativeConversationId: worker1.nativeSessionId,
            profileKey: 'default',
            provider: 'claude',
            rexBlockId: worker1BlockId,
            rexInstanceId: workspace.instanceId,
            rexServer: endpoint,
            rexSessionId: workspace.sessionId,
            stationId: workspace.stationId,
          })
          .unwrap();
        identity
          .bindRuntime({
            authority: 'manage',
            conversationId: worker2.canonicalConversationId,
            expectedGeneration: 0,
            nativeConversationId: worker2.nativeSessionId,
            profileKey: 'default',
            provider: 'codex',
            rexBlockId: worker2BlockId,
            rexInstanceId: workspace.instanceId,
            rexServer: endpoint,
            rexSessionId: workspace.sessionId,
            stationId: workspace.stationId,
          })
          .unwrap();

        const inbox = createInboxStore(identity).unwrap();
        const queue = createAttentionQueueStore(identity, {
          inboxStore: inbox,
          operatorActorId: operator.canonicalConversationId,
        });

        const approvalItem = queue.enqueue({
          agentId: worker1.canonicalConversationId,
          agentLabel: 'claude-worker-1',
          blockId: worker1BlockId,
          context: 'Command: bun test __tests__/attention-queue.test.ts',
          id: 'att-rex-1',
          impact: 80,
          kind: 'approval',
          provider: 'claude',
          stationId: workspace.stationId,
          summary: 'Approve test execution in radio-test',
        });
        const questionItem = queue.enqueue({
          agentId: worker2.canonicalConversationId,
          agentLabel: 'codex-worker-2',
          blockId: worker2BlockId,
          choices: ['Proceed with patch', 'Abort'],
          context: 'Worker 2 asks whether to apply the patch.',
          id: 'att-rex-2',
          impact: 40,
          kind: 'question',
          provider: 'codex',
          stationId: workspace.stationId,
          summary: 'Apply patch in radio-test?',
        });

        dataSource = createDashboardDataSource({
          dbPath,
          operatorActorId: operator.canonicalConversationId,
          server: endpoint,
          stationId: workspace.stationId,
        });

        const oscChunks: string[] = [];
        const session = createDashboardSession({
          anchorBlockId: workspace.starterBlockId,
          lifecycleClient: createRexBlockLifecycleClient(endpoint),
          listAttentionItems: () => dataSource?.listAttentionItems() ?? [],
          loadSnapshot: () =>
            dataSource?.loadSnapshot() ?? {
              agents: [],
              refreshedAt: new Date().toISOString(),
              warning: null,
              workspace: null,
            },
          operatorActorId: operator.canonicalConversationId,
          oscOutput: {
            write: (chunk) => {
              oscChunks.push(chunk);
            },
          },
          resolveAttention: (input) =>
            dataSource?.resolveAttention(input) ?? {
              item: null,
              message: 'unavailable',
              ok: false,
              reason: 'not_found',
            },
          server: endpoint,
        });

        session.refresh();

        // Initial OSC 7501 reports both workers as blocked.
        const initialOsc = oscChunks.join('');
        expect(initialOsc).toContain(
          `id=${worker1.canonicalConversationId}:state=blocked:kind=permission`
        );
        expect(initialOsc).toContain(
          `id=${worker2.canonicalConversationId}:state=blocked:kind=question`
        );

        const viewOptions = createDashboardViewOptions({
          ...session.callbacks,
          onQuit: () => {
            // No-op in test.
          },
        });
        const app = createTestApp({
          ...viewOptions,
          columns: 116,
          rows: 26,
        });
        app.settle();

        // 1. Open Attention Queue with '!' hotkey.
        app.press('!');
        app.settle();
        expect(session.state().viewMode).toBe('attention');
        expect(session.state().selectedAttentionId).toBe(approvalItem.id);

        // 2. Press 'f' to attach worker 1's detached block into a live floating layer on the isolated Rex server!
        app.press('f');
        app.settle();
        expect(session.state().statusMessage).toContain('floated');
        expect(session.state().statusMessage).toContain(worker1BlockId);

        // 3. Press 'a' to approve worker 1 -> delivers once, clears blocked OSC 7501, auto-advances to worker 2!
        oscChunks.length = 0;
        app.press('a');
        app.settle();
        expect(session.state().selectedAttentionId).toBe(questionItem.id);
        expect(oscChunks.join('')).toContain(
          `id=${worker1.canonicalConversationId}:state=working`
        );

        // 4. Press '1' to answer worker 2 -> delivers once, clears blocked OSC 7501, empties queue!
        oscChunks.length = 0;
        app.press('1');
        app.settle();
        expect(session.state().attentionItems).toHaveLength(0);
        expect(oscChunks.join('')).toContain(
          `id=${worker2.canonicalConversationId}:state=working`
        );

        // 5. Verify fresh poll from real Rex + SQLite keeps both workers unblocked!
        session.refresh();
        const refreshed1 = session
          .state()
          .orderedAgents.find(
            (agent) => agent.id === worker1.canonicalConversationId
          );
        const refreshed2 = session
          .state()
          .orderedAgents.find(
            (agent) => agent.id === worker2.canonicalConversationId
          );
        expect(refreshed1?.state).toBe('working');
        expect(refreshed2?.state).toBe('working');

        // 6. Verify strictly one-time delivery in InboxStore for each worker (no double delivery).
        const worker1Inbox = inbox
          .listInbox(worker1.canonicalConversationId)
          .unwrap();
        const worker2Inbox = inbox
          .listInbox(worker2.canonicalConversationId)
          .unwrap();
        expect(worker1Inbox).toHaveLength(1);
        expect(worker1Inbox[0]?.idempotencyKey).toBe(
          'attention-resolve:att-rex-1:gen:1'
        );
        expect(worker2Inbox).toHaveLength(1);
        expect(worker2Inbox[0]?.idempotencyKey).toBe(
          'attention-resolve:att-rex-2:gen:1'
        );
        expect(worker2Inbox[0]?.body).toContain('Proceed with patch');

        // Duplicate resolve attempt fails cleanly with already_resolved.
        const dup = queue.resolve({
          action: { type: 'approve' },
          expectedDigest: approvalItem.contentDigest,
          itemId: approvalItem.id,
        });
        expect(dup.ok).toBe(false);
        if (!dup.ok) {
          expect(dup.reason).toBe('already_resolved');
        }
        expect(
          inbox.listInbox(worker1.canonicalConversationId).unwrap()
        ).toHaveLength(1);
      } finally {
        dataSource?.close();
        identity.close();
        await server.stop();
        rmSync(tempDir, { force: true, recursive: true });
      }
    },
    25_000
  );
});

describe('Attention Queue review regressions (DIS-150)', () => {
  test('production intake via CLI enqueue-attention and structured hook observations (never bare blocked status)', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-att-intake-'));
    const dbPath = join(tempDir, 'dispatch.db');
    const identity = openIdentityStore(dbPath).unwrap();
    let dataSource: ReturnType<typeof createDashboardDataSource> | null = null;
    try {
      const station = identity.ensureStation({ name: 'intake-st' }).unwrap();
      const cliWorkerSession = '018f1f04-95d1-7b31-b90f-fdfb913ad101';
      const cliWorker = registerAgent(identity, {
        nativeSessionId: cliWorkerSession,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: cliWorker.canonicalConversationId,
          expectedGeneration: 0,
          nativeConversationId: cliWorkerSession,
          profileKey: 'default',
          provider: 'codex',
          rexBlockId: 'block:cli-worker',
          rexInstanceId: 'inst:1',
          rexServer: 'unix:///tmp/rex.sock',
          rexSessionId: 'session:dispatch',
          stationId: station.id,
        })
        .unwrap();

      const hookWorkerSession = '018f1f04-95d1-7b31-b90f-fdfb913ad102';
      const hookWorker = registerAgent(identity, {
        nativeSessionId: hookWorkerSession,
        profileKey: 'default',
        provider: 'claude',
        stationId: station.id,
      }).unwrap();
      const bareWorkerSession = '018f1f04-95d1-7b31-b90f-fdfb913ad103';
      const bareWorker = registerAgent(identity, {
        nativeSessionId: bareWorkerSession,
        profileKey: 'default',
        provider: 'claude',
        stationId: station.id,
      }).unwrap();

      const observations = new ObservationStore(identity);
      const inbox = createInboxStore(identity).unwrap();
      const nowIso = new Date().toISOString();
      // Worker sends a structured [attention:request] message to dispatch-operator
      // via InboxStore (exact scope + choices preserved).
      const operatorConv = identity
        .registerConversation({
          nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad199',
          profileKey: 'dispatch-operator',
          provider: 'codex',
          stationId: station.id,
        })
        .unwrap().conversation;
      inbox
        .send({
          body: `[attention:request] ${JSON.stringify({
            context: 'Command: bun test __tests__/attention-queue.test.ts',
            impact: 40,
            kind: 'approval',
            summary: 'Run bun test __tests__/attention-queue.test.ts',
          })}`,
          idempotencyKey: 'structured-intake-msg-1',
          recipientReference: operatorConv.id,
          senderActorId: hookWorker.canonicalConversationId,
          stationId: station.id,
        })
        .unwrap();
      // Bare permission_prompt hook (sanitized, no structured scope) -> must NOT fabricate approval.
      observations
        .recordNativeObservation({
          envelope: {
            captured_at: nowIso,
            hook_event_name: 'Notification',
            notification_type: 'permission_prompt',
            schema_version: 1,
            session_id: bareWorkerSession,
            source: 'claude',
          },
          nativeKey: {
            nativeConversationId: bareWorkerSession,
            profileKey: 'default',
            provider: 'claude',
            stationId: station.id,
          },
        })
        .unwrap();

      const tuiBin = fileURLToPath(new URL('../bin/tui.ts', import.meta.url));
      const proc = Bun.spawnSync(
        [
          process.execPath,
          tuiBin,
          'enqueue-attention',
          '--db',
          dbPath,
          '--agent-id',
          cliWorker.canonicalConversationId,
          '--kind',
          'approval',
          '--summary',
          'Run bun run build in workspace',
          '--context',
          'Command: bun run build',
          '--json',
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(proc.exitCode).toBe(0);
      const cliEnqueued = JSON.parse(proc.stdout.toString('utf-8')) as {
        id: string;
        targetGeneration: number | null;
      };
      expect(cliEnqueued.targetGeneration).toBe(1);

      dataSource = createDashboardDataSource({
        dbPath,
        stationId: station.id,
      });
      const pending = dataSource.listAttentionItems();
      expect(pending.some((item) => item.id === cliEnqueued.id)).toBe(true);
      expect(
        pending.some(
          (item) =>
            item.agentId === hookWorker.canonicalConversationId &&
            item.summary.includes('bun test __tests__/attention-queue.test.ts')
        )
      ).toBe(true);
      expect(
        pending.some(
          (item) => item.agentId === bareWorker.canonicalConversationId
        )
      ).toBe(false);
    } finally {
      dataSource?.close();
      identity.close();
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  test('long approval scope wraps without truncation and scrolls via keyboard before approval', () => {
    const longPrefix =
      '/Users/operator/workspaces/dispatch-next/packages/very-long-workspace-segment-alpha/scripts/run-migration.sh --target production --verify-checksum';
    const trailingOp = '&& rm -rf /tmp/second-hidden-operation';
    const fullCommand = `${longPrefix} ${trailingOp}`;
    const fullContext = `Command:\n${fullCommand}\n\n${Array.from({ length: 12 }, (_, idx) => `detail-line-${String(idx)}`).join('\n')}\nFINAL-MARKER-TOKEN`;
    const item = {
      agentId: 'rs_long_scope',
      agentLabel: 'codex-long',
      blockId: null,
      choices: [],
      contentDigest: computeAttentionDigest({
        context: fullContext,
        kind: 'approval',
        summary: `Execute ${fullCommand}`,
        targetGeneration: 1,
      }),
      context: fullContext,
      createdAt: '2026-12-09T02:00:00.000Z',
      id: 'att-long-1',
      impact: 50,
      kind: 'approval' as const,
      provider: 'codex' as const,
      requiresDigestPin: true,
      resolvedAt: null,
      sourceMessageId: null,
      stationId: 'st_01',
      status: 'pending' as const,
      summary: `Execute ${fullCommand}`,
      targetGeneration: 1,
      updatedAt: '2026-12-09T02:00:00.000Z',
    };

    const session = createDashboardSession({
      listAttentionItems: () => [item],
      loadSnapshot: () => ({
        agents: [],
        attentionItems: [item],
        refreshedAt: '2026-12-09T02:00:00.000Z',
        warning: null,
        workspace: null,
      }),
      oscOutput: { write: () => true },
    });
    session.refresh();

    const app = createTestApp({
      ...createDashboardViewOptions(session.callbacks),
      columns: 80,
      rows: 16,
    });
    app.settle();
    app.press('!');
    app.settle();

    const initialScreen = app.screen().join('\n');
    expect(initialScreen).toContain('second-hidden-operation');
    expect(initialScreen).not.toContain('FINAL-MARKER-TOKEN');
    app.press('G');
    app.settle();
    expect(app.screen().join('\n')).toContain('FINAL-MARKER-TOKEN');
  });

  test('atomic generation guard prevents replacement-binding admission, recovers interrupted resolving rows, and attributes human decisions to station operator', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dispatch-att-atomic-'));
    const dbPath = join(tempDir, 'dispatch.db');
    const identity = openIdentityStore(dbPath).unwrap();
    let dataSource: ReturnType<typeof createDashboardDataSource> | null = null;
    try {
      const station = identity.ensureStation({ name: 'atomic-st' }).unwrap();
      const workerSession = '018f1f04-95d1-7b31-b90f-fdfb913ad201';
      const worker = registerAgent(identity, {
        nativeSessionId: workerSession,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: worker.canonicalConversationId,
          expectedGeneration: 0,
          nativeConversationId: workerSession,
          profileKey: 'default',
          provider: 'codex',
          rexBlockId: 'block:gen1',
          rexInstanceId: 'inst:1',
          rexServer: 'unix:///tmp/rex.sock',
          rexSessionId: 'session:dispatch',
          stationId: station.id,
        })
        .unwrap();

      const inbox = createInboxStore(identity).unwrap();
      const queueNoActor = createAttentionQueueStore(identity, {
        inboxStore: inbox,
      });
      const item1 = queueNoActor.enqueue({
        agentId: worker.canonicalConversationId,
        agentLabel: 'codex-atomic',
        context: 'Run check',
        id: 'att-no-actor',
        kind: 'approval',
        provider: 'codex',
        stationId: station.id,
        summary: 'Approve check',
      });
      const deniedNoActor = queueNoActor.resolve({
        action: { type: 'approve' },
        expectedDigest: item1.contentDigest,
        itemId: item1.id,
      });
      expect(deniedNoActor.ok).toBe(false);
      if (!deniedNoActor.ok) {
        expect(deniedNoActor.reason).toBe('delivery_failed');
      }
      expect(
        inbox.listInbox(worker.canonicalConversationId).unwrap()
      ).toHaveLength(0);

      dataSource = createDashboardDataSource({
        dbPath,
        stationId: station.id,
      });
      const resolvedViaDataSource = dataSource.resolveAttention({
        action: { type: 'approve' },
        expectedDigest: item1.contentDigest,
        itemId: item1.id,
      });
      expect(resolvedViaDataSource.ok).toBe(true);
      if (resolvedViaDataSource.ok) {
        expect(resolvedViaDataSource.resolution.actorId).toBeTruthy();
        expect(resolvedViaDataSource.resolution.actorId).not.toBe(
          worker.canonicalConversationId
        );
      }
      const inboxMsgs = inbox
        .listInbox(worker.canonicalConversationId)
        .unwrap();
      expect(inboxMsgs).toHaveLength(1);
      expect(inboxMsgs[0]?.senderActorId).not.toBe(
        worker.canonicalConversationId
      );
      expect(inboxMsgs[0]?.recipientBindingGeneration).toBe(1);

      const itemGen1 = queueNoActor.enqueue({
        agentId: worker.canonicalConversationId,
        agentLabel: 'codex-atomic',
        context: 'Gen 1 command',
        id: 'att-gen1-rebind',
        kind: 'approval',
        provider: 'codex',
        stationId: station.id,
        summary: 'Approve gen 1 command',
        targetGeneration: 1,
      });
      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: worker.canonicalConversationId,
          expectedGeneration: 1,
          nativeConversationId: workerSession,
          profileKey: 'default',
          provider: 'codex',
          rexBlockId: 'block:gen2',
          rexInstanceId: 'inst:1',
          rexServer: 'unix:///tmp/rex.sock',
          rexSessionId: 'session:dispatch',
          stationId: station.id,
        })
        .unwrap();
      const operatorId =
        inboxMsgs[0]?.senderActorId ?? worker.canonicalConversationId;
      const directMismatch = inbox.send({
        activation: 'request_delivery',
        body: 'Should never admit to gen 2',
        expectedRecipientBindingGeneration: 1,
        idempotencyKey: 'direct-gen-mismatch-1',
        recipientReference: worker.canonicalConversationId,
        senderActorId: operatorId,
        stationId: station.id,
      });
      expect(directMismatch.isErr()).toBe(true);
      const rebindOutcome = dataSource.resolveAttention({
        action: { type: 'approve' },
        expectedDigest: itemGen1.contentDigest,
        itemId: itemGen1.id,
      });
      expect(rebindOutcome.ok).toBe(false);
      if (!rebindOutcome.ok) {
        expect(rebindOutcome.reason).toBe('generation_mismatch');
      }
      expect(
        inbox.listInbox(worker.canonicalConversationId).unwrap()
      ).toHaveLength(1);

      const itemUndelivered = queueNoActor.enqueue({
        agentId: worker.canonicalConversationId,
        agentLabel: 'codex-atomic',
        context: 'Interrupted before inbox write',
        id: 'att-crash-undelivered',
        kind: 'approval',
        provider: 'codex',
        stationId: station.id,
        summary: 'Approve interrupted undelivered',
      });
      const itemDelivered = queueNoActor.enqueue({
        agentId: worker.canonicalConversationId,
        agentLabel: 'codex-atomic',
        context: 'Interrupted after inbox write',
        id: 'att-crash-delivered',
        kind: 'approval',
        provider: 'codex',
        stationId: station.id,
        summary: 'Approve interrupted delivered',
      });
      const db = identity.databaseConnection();
      const deliveredKey = buildAttentionDeliveryKey(itemDelivered.id, 2);
      const preAdmitted = inbox
        .send({
          activation: 'request_delivery',
          body: 'Already admitted before crash',
          expectedRecipientBindingGeneration: 2,
          idempotencyKey: deliveredKey,
          recipientReference: worker.canonicalConversationId,
          senderActorId: operatorId,
          stationId: station.id,
        })
        .unwrap();
      db.query(
        "UPDATE attention_queue_items SET status = 'resolving', pending_intent_json = ? WHERE id = ?"
      ).run(
        JSON.stringify({
          action: 'approve',
          actorId: operatorId,
          choiceIndex: null,
          choiceValue: null,
          deliveryKey: buildAttentionDeliveryKey(itemUndelivered.id, 2),
          resolutionType: 'approved',
        }),
        itemUndelivered.id
      );
      db.query(
        "UPDATE attention_queue_items SET status = 'resolving', pending_intent_json = ? WHERE id = ?"
      ).run(
        JSON.stringify({
          action: 'approve',
          actorId: operatorId,
          choiceIndex: null,
          choiceValue: null,
          deliveryKey: deliveredKey,
          resolutionType: 'approved',
        }),
        itemDelivered.id
      );

      const reopened = createAttentionQueueStore(identity, {
        inboxStore: inbox,
      });
      expect(reopened.getItem(itemUndelivered.id)?.status).toBe('pending');
      expect(reopened.getItem(itemDelivered.id)?.status).toBe('resolved');
      const finalizedResolutions = reopened.listResolutions(itemDelivered.id);
      expect(finalizedResolutions).toHaveLength(1);
      expect(finalizedResolutions[0]?.deliveredMessageId).toBe(preAdmitted.id);
    } finally {
      dataSource?.close();
      identity.close();
      rmSync(tempDir, { force: true, recursive: true });
    }
  });
});
