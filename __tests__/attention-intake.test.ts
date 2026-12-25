import type { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerAgent } from '../src/admin/store.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import { createDashboardDataSource } from '../src/tui/data-source.js';

interface Intake {
  database: Database;
  dbPath: string;
  hostId: string;
  request: (key: string, fields: string) => void;
}

const withIntake = (run: (intake: Intake) => void): void => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-att-intake-'));
  const dbPath = join(directory, 'dispatch.db');
  const identity = openIdentityStore(dbPath).unwrap();
  try {
    const host = identity.ensureHost({ name: 'intake' }).unwrap();
    const enroll = (nativeSessionId: string): string =>
      registerAgent(identity, {
        hostId: host.id,
        nativeSessionId,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap().canonicalConversationId;
    const sender = enroll('018f1f04-95d1-7b31-b90f-fdfb913ad301');
    const recipient = enroll('018f1f04-95d1-7b31-b90f-fdfb913ad302');
    const inbox = createInboxStore(identity).unwrap();
    run({
      database: identity.databaseConnection(),
      dbPath,
      hostId: host.id,
      request: (key, fields) => {
        inbox
          .send({
            body: `[attention:request] {"kind":"approval","summary":"${key}"${fields}}`,
            hostId: host.id,
            idempotencyKey: key,
            recipientReference: recipient,
            senderActorId: sender,
          })
          .unwrap();
      },
    });
  } finally {
    identity.close();
    rmSync(directory, { force: true, recursive: true });
  }
};

describe('Structured attention request intake', () => {
  test('keeps impact between 0 and 100 and lists requests with extreme values', () => {
    withIntake(({ dbPath, hostId, request }) => {
      request('huge', ',"impact":1e300');
      request('negative', ',"impact":-1e300');
      request('fraction', ',"impact":40.9');
      request('unset', '');
      const source = createDashboardDataSource({ dbPath, hostId });
      try {
        for (const items of [
          source.loadSnapshot().attentionItems,
          source.listAttentionItems(),
        ]) {
          expect(
            items?.map(({ impact, summary }) => [summary, impact])
          ).toEqual([
            ['huge', 100],
            ['fraction', 40],
            ['unset', 2],
            ['negative', 0],
          ]);
        }
      } finally {
        source.close();
      }
    });
  });

  test('lists the other requests when one cannot be stored', () => {
    withIntake(({ database, dbPath, hostId, request }) => {
      const source = createDashboardDataSource({ dbPath, hostId });
      try {
        source.loadSnapshot();
        database.run(
          "CREATE TRIGGER refuse_one BEFORE INSERT ON attention_queue_items WHEN NEW.summary='bad' BEGIN SELECT RAISE(ABORT,'refused'); END"
        );
        request('before', '');
        request('bad', '');
        request('after', '');
        const snapshot = source.loadSnapshot();
        expect(
          snapshot.attentionItems?.map(({ summary }) => summary).toSorted()
        ).toEqual(['after', 'before']);
        expect(snapshot.warning).toContain(
          '1 attention request could not be listed'
        );
      } finally {
        source.close();
      }
    });
  });
});
