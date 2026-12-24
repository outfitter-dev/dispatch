import { describe, expect, test } from 'bun:test';

import {
  createLifecycleWebhookEmitter,
  validateWebhookTargetUrl,
} from '../src/events/webhooks.js';
import type { WebhookDnsLookupFn } from '../src/events/webhooks.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const WHSEC_SECRET = `whsec_${Buffer.from('dispatch-test-secret-32-bytes-ok').toString('base64')}`;
const EVENT = {
  blockId: null,
  completionSeq: 1,
  conversationId: null,
  correlationId: null,
  detail: {},
  eventId: 'delivery:1',
  hostId: 'ho_alpha',
  kind: 'session.turn_stopped',
  occurredAt: '2026-12-09T00:00:00.000Z',
  provider: 'codex',
} as const;

const withEmitter = async (
  lookupFn: WebhookDnsLookupFn,
  run: (harness: {
    advance: (ms: number) => void;
    emitter: ReturnType<
      ReturnType<typeof createLifecycleWebhookEmitter>['unwrap']
    >;
    fetched: string[];
  }) => Promise<void>,
  maxAttempts = 3
): Promise<void> => {
  const identity = openIdentityStore(':memory:').unwrap();
  const fetched: string[] = [];
  let now = Date.parse('2026-12-09T00:00:00.000Z');
  try {
    const emitter = createLifecycleWebhookEmitter({
      clock: () => new Date(now),
      database: identity.databaseConnection(),
      fetchFn: (url) => {
        fetched.push(url);
        return Promise.resolve(new Response('ok', { status: 200 }));
      },
      lookupFn,
      maxAttempts,
      targets: [{ secret: WHSEC_SECRET, url: 'https://hooks.example.com/in' }],
    }).unwrap();
    emitter.enqueue(EVENT);
    await run({
      advance: (ms) => {
        now += ms;
      },
      emitter,
      fetched,
    });
  } finally {
    identity.close();
  }
};

describe('Webhook target addresses', () => {
  test.each([
    '[::ffff:169.254.169.254]',
    '[::ffff:10.0.0.5]',
    '[::ffff:0.0.0.0]',
    '[::ffff:127.0.0.1]',
    '[64:ff9b::a9fe:a9fe]',
    '[::169.254.169.254]',
    '[2002:a00:5::1]',
    '[2002:a9fe:a9fe:1:2:3:4:5]',
    '[2002:7f00:1::]',
    '[2002:7f00::1]',
  ])('applies the IPv4 rules to the address carried by %s', (host) => {
    expect(validateWebhookTargetUrl(`https://${host}/hook`).isErr()).toBe(true);
  });

  test('keeps public and explicitly allowed private addresses usable', () => {
    for (const host of [
      '[2606:4700::1111]',
      '[::ffff:8.8.8.8]',
      '[2002:808:808::1]',
      '8.8.8.8',
    ]) {
      expect(validateWebhookTargetUrl(`https://${host}/hook`).isOk()).toBe(
        true
      );
    }
    expect(
      validateWebhookTargetUrl('https://[::ffff:10.0.0.5]/hook', {
        allowPrivateNetwork: true,
      }).isOk()
    ).toBe(true);
  });

  test.each(['::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '::ffff:10.0.0.5'])(
    'applies the IPv4 rules to a resolved %s',
    async (address) => {
      await withEmitter(
        () => Promise.resolve([{ address, family: 6 }]),
        async ({ emitter, fetched }) => {
          expect(await emitter.flushDue()).toMatchObject({ failedTerminal: 1 });
          expect(fetched).toEqual([]);
        }
      );
    }
  );
});

describe('Webhook name resolution', () => {
  test.each(['lookup error', 'empty answer'])(
    'retries after an %s and delivers once the name resolves',
    async (failure) => {
      let resolverUp = false;
      const lookup: WebhookDnsLookupFn = () => {
        if (resolverUp) {
          return Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
        }
        return failure === 'empty answer'
          ? Promise.resolve([])
          : Promise.reject(new Error('getaddrinfo EAI_AGAIN'));
      };
      await withEmitter(lookup, async ({ advance, emitter, fetched }) => {
        expect(await emitter.flushDue()).toEqual({
          delivered: 0,
          failedTerminal: 0,
          retried: 1,
        });
        expect(emitter.listDeliveries()[0]).toMatchObject({
          attempts: 1,
          lastError: expect.stringContaining('hooks.example.com'),
          status: 'pending',
        });
        expect(fetched).toEqual([]);
        resolverUp = true;
        advance(1000);
        expect(await emitter.flushDue()).toMatchObject({ delivered: 1 });
      });
    }
  );

  test('stops after the attempt limit when the name never resolves', async () => {
    await withEmitter(
      () => Promise.reject(new Error('getaddrinfo ENOTFOUND')),
      async ({ advance, emitter }) => {
        expect(await emitter.flushDue()).toMatchObject({ retried: 1 });
        advance(1000);
        expect(await emitter.flushDue()).toMatchObject({ failedTerminal: 1 });
        expect(emitter.listDeliveries()[0]).toMatchObject({
          attempts: 2,
          status: 'failed_terminal',
        });
      },
      2
    );
  });
});
