import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerAgent } from '../src/admin/store.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { AttentionQueueStore } from '../src/tui/attention-queue.js';
import type { AttentionQueueItem } from '../src/tui/attention-queue.js';
import { createDashboardDataSource } from '../src/tui/data-source.js';
import { createDashboardSession } from '../src/tui/session.js';

const withStore = (
  run: (context: { agentId: string; dbPath: string; hostId: string }) => void
): void => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-dash-lock-'));
  const dbPath = join(directory, 'dispatch.db');
  const identity = openIdentityStore(dbPath).unwrap();
  try {
    const host = identity.ensureHost({ name: 'contention' }).unwrap();
    const agent = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad401',
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
    run({
      agentId: agent.canonicalConversationId,
      dbPath,
      hostId: host.id,
    });
  } finally {
    identity.close();
    rmSync(directory, { force: true, recursive: true });
  }
};

const withWriteLock = (dbPath: string, run: () => void): void => {
  const blocker = new Database(dbPath);
  try {
    blocker.run('BEGIN IMMEDIATE');
    run();
    blocker.run('ROLLBACK');
  } finally {
    blocker.close();
  }
};

const emptySnapshot = {
  agents: [],
  refreshedAt: '2026-12-09T02:00:00.000Z',
  warning: null,
  workspace: null,
};

describe('Dashboard store contention', () => {
  test('two dashboards that list the same request share one item', () => {
    withStore(({ agentId, dbPath }) => {
      const stores = [
        openIdentityStore(dbPath).unwrap(),
        openIdentityStore(dbPath).unwrap(),
      ];
      try {
        const queues = stores.map((store) => new AttentionQueueStore(store));
        const items = queues.map((queue) =>
          queue.enqueue({
            agentId,
            agentLabel: 'codex',
            id: 'att_msg_shared',
            kind: 'question',
            summary: 'Which one?',
          })
        );
        expect(items[1]).toEqual(items[0]);
        expect(queues[0]?.listPending()).toHaveLength(1);
      } finally {
        for (const store of stores) {
          store.close();
        }
      }
    });
  });

  test('a store that fails while the dashboard opens it is opened again on the next poll', () => {
    withStore(({ agentId, dbPath, hostId }) => {
      const source = createDashboardDataSource({ dbPath, hostId });
      try {
        const database = new Database(dbPath);
        database.run('CREATE VIEW attention_queue_items AS SELECT 1 AS id');
        expect(() => source.loadSnapshot()).toThrow();
        database.run('DROP VIEW attention_queue_items');
        database.close();
        const queue = source.attentionQueue();
        expect(queue).not.toBeNull();
        queue?.enqueue({
          agentId,
          agentLabel: 'codex',
          kind: 'question',
          summary: 'Still here?',
        });
        expect(source.loadSnapshot().attentionItems).toHaveLength(1);
      } finally {
        source.close();
      }
    });
  });

  test('a dashboard without an inbox does not offer decisions until the inbox opens', () => {
    withStore(({ dbPath, hostId }) => {
      const source = createDashboardDataSource({ dbPath, hostId });
      try {
        const database = new Database(dbPath);
        database.run('CREATE VIEW inbox_messages AS SELECT 1 AS id');
        expect(() => source.loadSnapshot()).toThrow(
          'Could not prepare inbox database'
        );
        database.run('DROP VIEW inbox_messages');
        database.close();
        expect(source.attentionQueue()).not.toBeNull();
        expect(source.loadSnapshot().attentionItems).toEqual([]);
      } finally {
        source.close();
      }
    });
  });

  test('a failed poll keeps the last snapshot, shows a notice, and recovers', () => {
    let failing = false;
    const item = { id: 'att-1' };
    const session = createDashboardSession({
      loadSnapshot: () => {
        if (failing) {
          throw new Error('database is locked');
        }
        return {
          ...emptySnapshot,
          agents: [
            {
              attention: null,
              bindingGeneration: null,
              blockId: null,
              completionSeq: 0,
              cwd: null,
              id: item.id,
              label: 'codex-1',
              logs: [],
              messageTexts: [],
              origin: 'managed',
              progress: null,
              provider: 'codex',
              sessionId: null,
              state: 'idle',
              updatedAt: null,
              windowId: null,
            },
          ],
        };
      },
      oscOutput: { write: () => true },
    });
    session.refresh();
    failing = true;
    session.refresh();
    expect(session.state().orderedAgents).toHaveLength(1);
    expect(session.state().statusMessage).toBe(
      'Refresh failed: database is locked'
    );
    failing = false;
    session.refresh();
    expect(session.state().statusMessage).toBeNull();
  });

  test('a decision that cannot be written stays pending and reports the failure', () => {
    withStore(({ agentId, dbPath }) => {
      const identity = openIdentityStore(dbPath).unwrap();
      try {
        const queue = new AttentionQueueStore(identity);
        const queued: AttentionQueueItem = queue.enqueue({
          agentId,
          agentLabel: 'codex',
          kind: 'completion',
          summary: 'Done',
        });
        const session = createDashboardSession({
          attentionQueue: queue,
          loadSnapshot: () => emptySnapshot,
          oscOutput: { write: () => true },
        });
        session.refresh();
        withWriteLock(dbPath, () => {
          expect(
            session.resolveSelectedAttention({ type: 'confirm' })
          ).toMatchObject({ ok: false, reason: 'delivery_failed' });
        });
        expect(session.state().attentionBanner?.message).toContain('locked');
        expect(queue.getItem(queued.id)?.status).toBe('pending');
        expect(
          session.resolveSelectedAttention({ type: 'confirm' })
        ).toMatchObject({ ok: true });
      } finally {
        identity.close();
      }
    });
  });
});
