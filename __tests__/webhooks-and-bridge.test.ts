import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClaudeLifecycleChannelShim } from '../src/channel/lifecycle-channel.js';
import type { ClaudeLifecycleChannelNotification } from '../src/channel/lifecycle-channel.js';
import { startWorkerDaemon } from '../src/daemon/worker-daemon.js';
import type { DispatchLifecycleEvent } from '../src/daemon/worker-daemon.js';
import { createOutpostWakeBridgeHandler } from '../src/events/outpost-bridge.js';
import type { OutpostWakeDeliverable } from '../src/events/outpost-bridge.js';
import {
  createLifecycleWebhookEmitter,
  signStandardWebhook,
  stableWebhookId,
  validateWebhookTargetUrl,
  verifyStandardWebhookSignature,
} from '../src/events/webhooks.js';
import { appendHookRecord } from '../src/hooks/capture.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const WHSEC_SECRET = `whsec_${Buffer.from('dispatch-webhook-signing-secret-32b').toString('base64')}`;
const CODEX_UUID = '018f1f04-95d1-7b31-b90f-fdfb913ad961';

describe('Signed Standard Webhooks, Outpost wake bridge, and Claude lifecycle channel (DIS-148)', () => {
  test('validates HTTPS and SSRF rules for webhook target URLs', () => {
    expect(
      validateWebhookTargetUrl('http://127.0.0.1:8787/webhooks/dispatch').isOk()
    ).toBe(true);
    expect(
      validateWebhookTargetUrl('https://hooks.outpost.example/wake').isOk()
    ).toBe(true);
    // Reject plaintext non-loopback HTTP.
    expect(
      validateWebhookTargetUrl('http://hooks.outpost.example/wake').isErr()
    ).toBe(true);
    // Reject cloud metadata & private RFC1918 targets by default.
    expect(
      validateWebhookTargetUrl(
        'https://169.254.169.254/latest/meta-data'
      ).isErr()
    ).toBe(true);
    expect(
      validateWebhookTargetUrl('https://metadata.google.internal/').isErr()
    ).toBe(true);
    expect(validateWebhookTargetUrl('https://10.0.0.5/hook').isErr()).toBe(
      true
    );
    expect(validateWebhookTargetUrl('https://192.168.1.50/hook').isErr()).toBe(
      true
    );
    // Explicit private-network opt-in allows private tailnet IP while still blocking 169.254.x.x.
    expect(
      validateWebhookTargetUrl('https://100.64.0.12/hook', {
        allowPrivateNetwork: true,
      }).isOk()
    ).toBe(true);
    expect(
      validateWebhookTargetUrl('https://169.254.169.254/hook', {
        allowPrivateNetwork: true,
      }).isErr()
    ).toBe(true);
  });

  test('signs and verifies Standard Webhooks headers (v1 HMAC-SHA256) with timestamp tolerance', () => {
    const payload = JSON.stringify({ kind: 'session.turn_stopped' });
    const webhookId = stableWebhookId('obs:42');
    const timestampSec = 1_795_543_200;
    const signature = signStandardWebhook({
      payload,
      secret: WHSEC_SECRET,
      timestampSec,
      webhookId,
    });
    expect(signature.startsWith('v1,')).toBe(true);

    expect(
      verifyStandardWebhookSignature({
        nowSec: timestampSec + 10,
        payload,
        secret: WHSEC_SECRET,
        signatureHeader: signature,
        timestampHeader: String(timestampSec),
        webhookIdHeader: webhookId,
      })
    ).toBe(true);

    // Tampered payload or stale timestamp rejected.
    expect(
      verifyStandardWebhookSignature({
        nowSec: timestampSec + 10,
        payload: `${payload} `,
        secret: WHSEC_SECRET,
        signatureHeader: signature,
        timestampHeader: String(timestampSec),
        webhookIdHeader: webhookId,
      })
    ).toBe(false);
    expect(
      verifyStandardWebhookSignature({
        nowSec: timestampSec + 600,
        payload,
        secret: WHSEC_SECRET,
        signatureHeader: signature,
        timestampHeader: String(timestampSec),
        webhookIdHeader: webhookId,
      })
    ).toBe(false);
  });

  test('retries 5xx with bounded backoff and stable webhook-id, and stops immediately on 4xx/410', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    let nowMs = Date.parse('2026-12-09T04:00:00.000Z');
    try {
      const seenHeaders: Record<string, string>[] = [];
      let callCount = 0;

      const emitter = createLifecycleWebhookEmitter({
        baseBackoffMs: 1000,
        clock: () => new Date(nowMs),
        database: identity.databaseConnection(),
        fetchFn: (_url, init) => {
          callCount += 1;
          seenHeaders.push(init.headers as Record<string, string>);
          if (callCount === 1) {
            return Promise.resolve(new Response('oops', { status: 503 }));
          }
          if (callCount === 2) {
            return Promise.resolve(new Response('ok', { status: 200 }));
          }
          return Promise.resolve(new Response('gone', { status: 410 }));
        },
        maxAttempts: 4,
        targets: [
          {
            secret: WHSEC_SECRET,
            url: 'http://127.0.0.1:9999/hooks/dispatch',
          },
        ],
      }).unwrap();

      const ev1: DispatchLifecycleEvent = {
        blockId: 'block:w1',
        completionSeq: 1,
        conversationId: 'rs_0123456789abcdefghjkmnpq',
        correlationId: 'corr-abc-123',
        detail: { hookEventName: 'Stop' },
        eventId: 'obs:101',
        kind: 'session.turn_stopped',
        occurredAt: '2026-12-09T04:00:00.000Z',
        provider: 'codex',
        stationId: 'st_0123456789abcdefghjkmnpq',
      };
      // Enqueue twice -> deduplicated by stable webhook-id!
      expect(emitter.enqueue(ev1)).toBe(1);
      expect(emitter.enqueue(ev1)).toBe(0);

      // Attempt 1 -> 503 retried with 1000ms backoff.
      expect(await emitter.flushDue()).toEqual({
        delivered: 0,
        failedTerminal: 0,
        retried: 1,
      });
      // Before backoff expires -> not due yet.
      nowMs += 500;
      expect(await emitter.flushDue()).toEqual({
        delivered: 0,
        failedTerminal: 0,
        retried: 0,
      });
      // After backoff -> attempt 2 succeeds with identical webhook-id!
      nowMs += 600;
      expect(await emitter.flushDue()).toEqual({
        delivered: 1,
        failedTerminal: 0,
        retried: 0,
      });
      expect(seenHeaders[0]?.['webhook-id']).toBe(
        seenHeaders[1]?.['webhook-id']
      );

      // Event 2 -> 410 Gone immediately becomes failed_terminal with ZERO retries.
      const ev2: DispatchLifecycleEvent = {
        ...ev1,
        eventId: 'obs:102',
        kind: 'session.exited',
      };
      emitter.enqueue(ev2);
      expect(await emitter.flushDue()).toEqual({
        delivered: 0,
        failedTerminal: 1,
        retried: 0,
      });
      nowMs += 60_000;
      expect(await emitter.flushDue()).toEqual({
        delivered: 0,
        failedTerminal: 0,
        retried: 0,
      });
      const records = emitter.listDeliveries();
      const failed = records.find((r) => r.eventId === 'obs:102');
      expect(failed).toMatchObject({
        attempts: 1,
        lastHttpStatus: 410,
        status: 'failed_terminal',
      });
    } finally {
      identity.close();
    }
  });

  test('bridges Mini worker daemon lifecycle transitions through signed Standard Webhooks into Outpost SEP-3415 wakes', async () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-outpost-bridge-'));
    const identity = openIdentityStore(':memory:').unwrap();
    const wakes: OutpostWakeDeliverable[] = [];
    const bridgeHandler = createOutpostWakeBridgeHandler({
      onWake: (wake) => {
        wakes.push(wake);
      },
      secret: WHSEC_SECRET,
    });
    const bridgeServer = Bun.serve({
      fetch: bridgeHandler,
      hostname: '127.0.0.1',
      port: 0,
    });

    try {
      const station = identity.ensureStation({ name: 'mini' }).unwrap();
      const bridgeUrl = `http://127.0.0.1:${bridgeServer.port}/webhooks/dispatch`;
      const webhookEmitter = createLifecycleWebhookEmitter({
        database: identity.databaseConnection(),
        targets: [{ secret: WHSEC_SECRET, url: bridgeUrl }],
      }).unwrap();

      const daemon = startWorkerDaemon({
        hookStateDir: hookDir,
        identity,
        pollIntervalMs: 0,
        startRexEventStream: false,
        stationId: station.id,
        webhookEmitter,
      });

      const now = new Date();
      appendHookRecord(
        hookDir,
        {
          captured_at: now.toISOString(),
          hook_event_name: 'UserPromptSubmit',
          schema_version: 1,
          session_id: CODEX_UUID,
          source: 'codex',
        },
        now
      );
      appendHookRecord(
        hookDir,
        {
          captured_at: new Date(now.getTime() + 50).toISOString(),
          hook_event_name: 'Stop',
          schema_version: 1,
          session_id: CODEX_UUID,
          source: 'codex',
        },
        now
      );

      await daemon.runTick();
      await daemon.stop();

      expect(wakes.map((w) => w.sep3415EventType)).toEqual([
        'dispatch.session.working',
        'dispatch.session.turn_stopped',
      ]);
      expect(wakes[1]?.target.completionSeq).toBe(1);
      expect(wakes[1]?.stationId).toBe(station.id);
      expect(wakes[1]?.source).toBe('dispatch-next');
      expect(wakes[1]?.summary).toContain('finished turn');
    } finally {
      await bridgeServer.stop(true);
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    }
  });

  test('opt-in Claude Code stdio lifecycle channel shim emits notifications/claude/channel wakes', async () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-claude-shim-'));
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const station = identity.ensureStation({ name: 'local' }).unwrap();
      const notifications: ClaudeLifecycleChannelNotification[] = [];
      let closed = false;

      const shim = createClaudeLifecycleChannelShim({
        connect: (factory) => {
          factory();
          return Promise.resolve({
            close: () => {
              closed = true;
              return Promise.resolve();
            },
          });
        },
        hookStateDir: hookDir,
        identity,
        notify: (_server, payload) => {
          notifications.push(payload);
          return Promise.resolve();
        },
        pollIntervalMs: 0,
        startRexEventStream: false,
        stationId: station.id,
      });

      const connected = await shim.connect();
      expect(connected.isOk()).toBe(true);

      const now = new Date();
      appendHookRecord(
        hookDir,
        {
          captured_at: now.toISOString(),
          hook_event_name: 'UserPromptSubmit',
          schema_version: 1,
          session_id: CODEX_UUID,
          source: 'codex',
        },
        now
      );
      appendHookRecord(
        hookDir,
        {
          captured_at: new Date(now.getTime() + 50).toISOString(),
          hook_event_name: 'Stop',
          schema_version: 1,
          session_id: CODEX_UUID,
          source: 'codex',
        },
        now
      );

      await shim.daemon.runTick();
      await shim.stop();

      expect(closed).toBe(true);
      expect(notifications).toHaveLength(2);
      expect(notifications[1]).toMatchObject({
        method: 'notifications/claude/channel',
        params: {
          meta: {
            kind: 'session.turn_stopped',
            provider: 'codex',
            station_id: station.id,
          },
        },
      });
    } finally {
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    }
  });
});
