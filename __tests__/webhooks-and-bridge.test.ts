import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Trails from '@ontrails/core';

import { registerAgent } from '../src/admin/store.js';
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
  validateWebhookSecret,
  validateWebhookTargetUrl,
  verifyStandardWebhookSignature,
} from '../src/events/webhooks.js';
import { appendHookRecord } from '../src/hooks/capture.js';
import { recordWorkerOwnership } from '../src/runtime/worker-ownership.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';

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
        hostId: 'ho_0123456789abcdefghjkmnpq',
        kind: 'session.turn_stopped',
        occurredAt: '2026-12-09T04:00:00.000Z',
        provider: 'codex',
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
      const host = identity.ensureHost({ name: 'mini' }).unwrap();
      const bridgeUrl = `http://127.0.0.1:${bridgeServer.port}/webhooks/dispatch`;
      const webhookEmitter = createLifecycleWebhookEmitter({
        database: identity.databaseConnection(),
        targets: [{ secret: WHSEC_SECRET, url: bridgeUrl }],
      }).unwrap();

      const daemon = startWorkerDaemon({
        hookStateDir: hookDir,
        hostId: host.id,
        identity,
        pollIntervalMs: 0,
        startRexEventStream: false,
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
      expect(wakes[1]?.hostId).toBe(host.id);
      expect(wakes[1]?.source).toBe('dispatch-next');
      expect(wakes[1]?.summary).toContain('finished turn');
    } finally {
      await bridgeServer.stop(true);
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    }
  });

  describe('overlapping redeliveries to the Outpost wake bridge', () => {
    const nowSec = 1_796_000_000;
    const signedRequest = (): Request => {
      const payload = JSON.stringify({
        blockId: 'block:1',
        completionSeq: 1,
        conversationId: null,
        correlationId: null,
        detail: {},
        eventId: 'overlap:1',
        hostId: 'ho_alpha',
        kind: 'session.turn_stopped',
        occurredAt: '2026-12-09T00:00:00.000Z',
        provider: 'codex',
        schemaVersion: 1,
      });
      return new Request('http://127.0.0.1/bridge', {
        body: payload,
        headers: {
          'webhook-id': 'msg_overlap',
          'webhook-signature': signStandardWebhook({
            payload,
            secret: WHSEC_SECRET,
            timestampSec: nowSec,
            webhookId: 'msg_overlap',
          }),
          'webhook-timestamp': String(nowSec),
        },
        method: 'POST',
      });
    };

    test('wake once and answer the duplicate after the first wake settles', async () => {
      const release = Promise.withResolvers<null>();
      let wakes = 0;
      const handler = createOutpostWakeBridgeHandler({
        nowSec: () => nowSec,
        onWake: async () => {
          wakes += 1;
          await release.promise;
        },
        secret: WHSEC_SECRET,
      });
      const responses = Promise.all([
        handler(signedRequest()),
        handler(signedRequest()),
      ]);
      await Bun.sleep(5);
      release.resolve(null);
      const settled = await responses;
      const bodies = await Promise.all(
        settled.map((response) => response.json())
      );
      expect(wakes).toBe(1);
      expect(bodies.map((body) => body.deduplicated).toSorted()).toEqual([
        false,
        true,
      ]);
    });

    test('a failed wake fails every waiter and leaves the id retryable', async () => {
      let wakes = 0;
      const handler = createOutpostWakeBridgeHandler({
        nowSec: () => nowSec,
        onWake: async () => {
          wakes += 1;
          await Bun.sleep(5);
          if (wakes === 1) {
            throw new Error('outpost offline');
          }
        },
        secret: WHSEC_SECRET,
      });
      const settled = await Promise.allSettled([
        handler(signedRequest()),
        handler(signedRequest()),
      ]);
      expect(settled.map(({ status }) => status)).toEqual([
        'rejected',
        'rejected',
      ]);
      const retry = await handler(signedRequest());
      expect(await retry.json()).toMatchObject({ deduplicated: false });
      expect(wakes).toBe(2);
    });
  });

  test('opt-in Claude Code stdio lifecycle channel shim emits notifications/claude/channel wakes', async () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-claude-shim-'));
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const host = identity.ensureHost({ name: 'local' }).unwrap();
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
        hostId: host.id,
        identity,
        notify: (_server, payload) => {
          notifications.push(payload);
          return Promise.resolve();
        },
        pollIntervalMs: 0,
        startRexEventStream: false,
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
            host_id: host.id,
            kind: 'session.turn_stopped',
            provider: 'codex',
          },
        },
      });
    } finally {
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    }
  });

  test('review regressions (DIS-148): active-target filtering, host-scoped webhook IDs, malformed secrets, DNS SSRF guard, and bridge header/body bounds', async () => {
    // 1. Malformed / short whsec_ secrets fail closed everywhere.
    expect(validateWebhookSecret('whsec_').isErr()).toBe(true);
    expect(validateWebhookSecret('whsec_!!!not-base64!!!').isErr()).toBe(true);
    expect(
      validateWebhookSecret(
        `whsec_${Buffer.from('short').toString('base64')}`
      ).isErr()
    ).toBe(true);
    expect(
      verifyStandardWebhookSignature({
        nowSec: 1_765_000_000,
        payload: '{}',
        secret: 'whsec_!!!',
        signatureHeader: 'v1,abc',
        timestampHeader: '1765000000',
        webhookIdHeader: 'msg_1',
      })
    ).toBe(false);

    // 2. Two hosts with the same local eventId produce distinct webhook IDs and both wake a shared bridge.
    expect(stableWebhookId('obs:42', 'ho_host_a')).not.toBe(
      stableWebhookId('obs:42', 'ho_host_b')
    );

    const wakes: OutpostWakeDeliverable[] = [];
    const bridge = createOutpostWakeBridgeHandler({
      maxBodyBytes: 2048,
      nowSec: () => 1_765_000_000,
      onWake: (wake) => {
        wakes.push(wake);
      },
      secret: WHSEC_SECRET,
    });

    // 3. Bridge rejects missing headers BEFORE reading body stream and returns 413 on oversized bodies.
    let bodyReadAttempted = false;
    const unreadStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyReadAttempted = true;
          controller.enqueue(new TextEncoder().encode('should never be read'));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const noHeaderReq = new Request('http://127.0.0.1/webhooks/dispatch', {
      body: unreadStream,
      method: 'POST',
    });
    const noHeaderRes = await bridge(noHeaderReq);
    expect(noHeaderRes.status).toBe(401);
    expect(noHeaderReq.bodyUsed).toBe(false);
    expect(bodyReadAttempted).toBe(false);

    const oversizePayload = 'x'.repeat(4096);
    const oversizeSig = signStandardWebhook({
      payload: oversizePayload,
      secret: WHSEC_SECRET,
      timestampSec: 1_765_000_000,
      webhookId: 'msg_oversize',
    });
    const oversizeRes = await bridge(
      new Request('http://127.0.0.1/webhooks/dispatch', {
        body: oversizePayload,
        headers: {
          'webhook-id': 'msg_oversize',
          'webhook-signature': oversizeSig,
          'webhook-timestamp': '1765000000',
        },
        method: 'POST',
      })
    );
    expect(oversizeRes.status).toBe(413);

    // 4. Shared bridge receives obs:42 from both host A and host B without collision.
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const db = identity.databaseConnection();
      const hostEmitter = createLifecycleWebhookEmitter({
        clock: () => new Date(1_765_000_000 * 1000),
        database: db,
        fetchFn: (url, init) => bridge(new Request(url, init)),
        targets: [{ secret: WHSEC_SECRET, url: 'http://127.0.0.1:9999/wake' }],
      }).unwrap();
      for (const hostId of ['ho_alpha', 'ho_beta']) {
        hostEmitter.enqueue({
          blockId: null,
          completionSeq: 1,
          conversationId: 'rs_worker',
          correlationId: null,
          detail: {},
          eventId: 'obs:42',
          hostId,
          kind: 'session.turn_stopped',
          occurredAt: '2026-12-09T00:00:00.000Z',
          provider: 'codex',
        });
      }
      const flushed = await hostEmitter.flushDue();
      expect(flushed.delivered).toBe(2);
      expect(wakes.map((w) => w.hostId)).toEqual(['ho_alpha', 'ho_beta']);

      // 5. 55 retired pending rows for an old URL never starve the active replacement target.
      const retiredEmitter = createLifecycleWebhookEmitter({
        database: db,
        targets: [
          { secret: WHSEC_SECRET, url: 'http://127.0.0.1:9998/retired' },
        ],
      }).unwrap();
      for (let i = 0; i < 55; i += 1) {
        retiredEmitter.enqueue({
          blockId: null,
          completionSeq: null,
          conversationId: null,
          correlationId: null,
          detail: {},
          eventId: `retired:${String(i)}`,
          hostId: 'ho_alpha',
          kind: 'session.working',
          occurredAt: '2026-12-09T00:00:00.000Z',
          provider: 'codex',
        });
      }
      let activeHitCount = 0;
      const replacementEmitter = createLifecycleWebhookEmitter({
        database: db,
        fetchFn: () => {
          activeHitCount += 1;
          return Promise.resolve(new Response('ok', { status: 200 }));
        },
        targets: [
          { secret: WHSEC_SECRET, url: 'http://127.0.0.1:9997/active' },
        ],
      }).unwrap();
      replacementEmitter.enqueue({
        blockId: null,
        completionSeq: 2,
        conversationId: null,
        correlationId: null,
        detail: {},
        eventId: 'fresh:1',
        hostId: 'ho_alpha',
        kind: 'session.turn_stopped',
        occurredAt: '2026-12-09T00:01:00.000Z',
        provider: 'codex',
      });
      const replacementFlush = await replacementEmitter.flushDue();
      expect(replacementFlush.delivered).toBe(1);
      expect(activeHitCount).toBe(1);

      // 6. DNS SSRF guard blocks DNS hostname resolving to private/metadata IP before calling fetchFn.
      let ssrfFetchCalled = false;
      const dnsEmitter = createLifecycleWebhookEmitter({
        database: db,
        fetchFn: () => {
          ssrfFetchCalled = true;
          return Promise.resolve(new Response('ok', { status: 200 }));
        },
        lookupFn: () => Promise.resolve([{ address: '10.0.0.42', family: 4 }]),
        targets: [
          { secret: WHSEC_SECRET, url: 'https://rebind.example.com/hook' },
        ],
      }).unwrap();
      dnsEmitter.enqueue({
        blockId: null,
        completionSeq: 3,
        conversationId: null,
        correlationId: null,
        detail: {},
        eventId: 'ssrf:1',
        hostId: 'ho_alpha',
        kind: 'session.turn_stopped',
        occurredAt: '2026-12-09T00:02:00.000Z',
        provider: 'codex',
      });
      const ssrfFlush = await dnsEmitter.flushDue();
      expect(ssrfFlush.failedTerminal).toBe(1);
      expect(ssrfFetchCalled).toBe(false);
    } finally {
      identity.close();
    }
  });

  test('review regressions (DIS-148): restart resumes durable reply cursor, slow webhooks do not stall ticks, and Claude lifecycle shim is strictly observeOnly', async () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'dispatch-daemon-reg-'));
    const dbPath = join(hookDir, 'dispatch.db');
    const identity = openIdentityStore(dbPath).unwrap();
    try {
      const host = identity.ensureHost({ name: 'mini-reg' }).unwrap();
      const operator = identity
        .registerConversation({
          hostId: host.id,
          nativeConversationId: '018f1f04-95d1-7b31-b90f-fdfb913ad980',
          profileKey: 'dispatch-operator',
          provider: 'codex',
        })
        .unwrap().conversation;
      const worker = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: CODEX_UUID,
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      identity
        .bindRuntime({
          authority: 'manage',
          conversationId: worker.canonicalConversationId,
          expectedGeneration: 0,
          hostId: host.id,
          nativeConversationId: CODEX_UUID,
          profileKey: 'default',
          provider: 'codex',
          rexBlockId: 'block:codex-1',
          rexInstanceId: 'inst:1',
          rexServer: 'unix:///tmp/rex.sock',
          rexSessionId: 'session:1',
        })
        .unwrap();
      recordWorkerOwnership(identity, {
        childConversationId: worker.canonicalConversationId,
        hostId: host.id,
        outliveParent: false,
        parentConversationId: operator.id,
      }).unwrap();
      const inbox = createInboxStore(identity).unwrap();

      // 1. Start worker daemon #1 (initializes durable cursors) then stop it.
      const slowDeliveries: string[] = [];
      const emitter1 = createLifecycleWebhookEmitter({
        database: identity.databaseConnection(),
        fetchFn: async (_url, init) => {
          await Bun.sleep(250);
          slowDeliveries.push(String(init.body));
          return new Response('ok', { status: 200 });
        },
        targets: [{ secret: WHSEC_SECRET, url: 'http://127.0.0.1:9996/slow' }],
      }).unwrap();
      const daemon1 = startWorkerDaemon({
        hookStateDir: hookDir,
        hostId: host.id,
        identity,
        pollIntervalMs: 0,
        startRexEventStream: false,
        webhookEmitter: emitter1,
      });
      await daemon1.runTick();
      await daemon1.stop();

      // 2. While worker is stopped, admit a message and commit a reply fact!
      const msg = inbox
        .send({
          activation: 'request_delivery',
          body: 'Please run check',
          hostId: host.id,
          idempotencyKey: 'restart-msg-1',
          recipientReference: worker.canonicalConversationId,
          senderActorId: operator.id,
        })
        .unwrap();
      inbox
        .reply({
          body: 'Check passed!',
          idempotencyKey: 'restart-reply-1',
          messageId: msg.id,
          provenance: { kind: 'native_tool', reference: 'codex:reply-1' },
          recipientActorId: worker.canonicalConversationId,
        })
        .unwrap();

      // 3. Launching Claude lifecycle channel shim (observeOnly) must NOT auto-deliver the pending message!
      const shim = createClaudeLifecycleChannelShim({
        hookStateDir: hookDir,
        hostId: host.id,
        identity,
        pollIntervalMs: 0,
        startRexEventStream: false,
      });
      const shimSummary = await shim.daemon.runTick();
      await shim.stop();
      expect(shimSummary.autoDelivered).toBe(0);
      const attemptCountAfterShim = identity
        .databaseConnection()
        .query<{ count: number }, []>(
          'SELECT count(*) AS count FROM inbox_delivery_attempts'
        )
        .get()?.count;
      expect(attemptCountAfterShim).toBe(0);

      // 4. Restart worker daemon #2 -> resumes durable reply cursor, queues session.replied,
      //    AND runTick() returns immediately without waiting for the 250ms slow webhook!
      const daemon2 = startWorkerDaemon({
        hookStateDir: hookDir,
        hostId: host.id,
        identity,
        pollIntervalMs: 0,
        startRexEventStream: false,
        submitCodexQueue: () =>
          Promise.resolve(
            Trails.Result.ok({
              queueId: 'q-1',
              status: 'accepted_pending' as const,
              threadId: CODEX_UUID,
            })
          ),
        webhookEmitter: emitter1,
      });
      const tickStart = Date.now();
      const summary2 = await daemon2.runTick();
      const tickDurationMs = Date.now() - tickStart;
      expect(summary2.repliesObserved).toBe(1);
      expect(tickDurationMs).toBeLessThan(180);
      await daemon2.stop();
      expect(slowDeliveries.some((b) => b.includes('session.replied'))).toBe(
        true
      );
    } finally {
      identity.close();
      rmSync(hookDir, { force: true, recursive: true });
    }
  });
});
