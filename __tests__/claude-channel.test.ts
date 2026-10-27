import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startClaudeChannelBridge } from '../src/providers/claude-channel.js';
import { submitClaudeChannel } from '../src/providers/claude-channel-client.js';
import {
  CLAUDE_CHANNEL_MAX_CONTENT_BYTES,
  CLAUDE_CHANNEL_MAX_REQUEST_BYTES,
} from '../src/providers/claude-channel-protocol.js';
import type { ClaudeChannelBridge } from '../src/providers/claude-channel.js';
import type { ClaudeChannelClientRunner } from '../src/providers/claude-channel-client.js';
import type {
  ClaudeChannelDeliveryRequest,
  ClaudeChannelMetadata,
} from '../src/providers/claude-channel-protocol.js';

const directories: string[] = [];
const bridges: ClaudeChannelBridge[] = [];
const servers: Bun.Server<undefined>[] = [];

const refusedRunner: ClaudeChannelClientRunner = () => {
  const error = new Error('refused');
  Object.defineProperty(error, 'code', { value: 'ECONNREFUSED' });
  return Promise.reject(error);
};

const excessiveRunner: ClaudeChannelClientRunner = () =>
  Promise.resolve(new Response('x'.repeat(8193)));

const delivery: ClaudeChannelDeliveryRequest = {
  content: 'Review delivery d91a and report the result.',
  deliveryId: 'delivery_01jbm9n22q9z5s4y8f0g7h6k3m',
  nativeSessionId: '42cf4487-c0e8-4def-8d0e-8fdabd028286',
  ownerGeneration: 7,
  ownerId: 'rs_00000000000000000000000001',
};

const temporarySocket = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-claude-channel-'));
  directories.push(directory);
  chmodSync(directory, 0o700);
  return join(directory, 'channel.sock');
};

const openBridge = (
  socketPath: string,
  overrides: Partial<Parameters<typeof startClaudeChannelBridge>[0]> = {}
): ClaudeChannelBridge => {
  const started = startClaudeChannelBridge({
    authorizeDelivery: () => true,
    isReady: () => true,
    nativeSessionId: delivery.nativeSessionId,
    notify: () => Promise.resolve(),
    ownerGeneration: delivery.ownerGeneration,
    ownerId: delivery.ownerId,
    socketPath,
    ...overrides,
  });
  expect(started.isOk()).toBe(true);
  if (started.isErr()) {
    throw started.error;
  }
  bridges.push(started.value);
  return started.value;
};

const unixFetch = (
  socketPath: string,
  path: string,
  init: RequestInit = {}
): Promise<Response> =>
  fetch(`http://localhost${path}`, { ...init, unix: socketPath });

const post = (
  socketPath: string,
  request: Readonly<Record<string, unknown>> = delivery
): Promise<Response> =>
  unixFetch(socketPath, '/v1/deliver', {
    body: JSON.stringify(request),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    await bridge.stop();
  }
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('Claude channel bridge', () => {
  test('publishes health only while the native channel is ready', async () => {
    let ready = false;
    const socketPath = temporarySocket();
    openBridge(socketPath, { isReady: () => ready });

    const unavailable = await unixFetch(socketPath, '/v1/health');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ status: 'not_ready' });

    ready = true;
    const healthy = await unixFetch(socketPath, '/v1/health');
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ status: 'ready' });
  });

  test('rejects stale routing facts and unreadiness before notifying', async () => {
    let ready = true;
    let notifications = 0;
    const socketPath = temporarySocket();
    openBridge(socketPath, {
      isReady: () => ready,
      notify: () => {
        notifications += 1;
        return Promise.resolve();
      },
    });

    for (const stale of [
      { ...delivery, ownerId: 'rs_00000000000000000000000002' },
      { ...delivery, ownerGeneration: delivery.ownerGeneration + 1 },
      {
        ...delivery,
        nativeSessionId: 'a0078969-d499-46b9-8ea8-2cd5a69b4029',
      },
    ]) {
      const response = await post(socketPath, stale);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        deliveryId: delivery.deliveryId,
        outcome: 'rejected',
        reason: 'stale_owner',
      });
    }

    ready = false;
    const unavailable = await post(socketPath);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      deliveryId: delivery.deliveryId,
      outcome: 'rejected',
      reason: 'not_ready',
    });
    expect(notifications).toBe(0);
  });

  test('rejects a delivery that is not authorized by the durable ledger', async () => {
    let notifications = 0;
    const socketPath = temporarySocket();
    openBridge(socketPath, {
      authorizeDelivery: () => false,
      notify: () => {
        notifications += 1;
        return Promise.resolve();
      },
    });

    const rejected = await post(socketPath);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({
      deliveryId: delivery.deliveryId,
      outcome: 'rejected',
      reason: 'unauthorized_delivery',
    });
    expect(notifications).toBe(0);
  });

  test('awaits the native notification and returns accepted_pending evidence', async () => {
    let observed:
      | { content: string; metadata: ClaudeChannelMetadata }
      | undefined;
    let release: (() => void) | undefined;
    const notificationStarted = Promise.withResolvers<null>();
    const socketPath = temporarySocket();
    openBridge(socketPath, {
      notify: async (content, metadata) => {
        observed = { content, metadata };
        notificationStarted.resolve(null);
        const pending = Promise.withResolvers<null>();
        release = () => pending.resolve(null);
        await pending.promise;
      },
    });

    let settled = false;
    const responsePromise = post(socketPath).then((response) => {
      settled = true;
      return response;
    });
    await notificationStarted.promise;
    expect(observed).toEqual({
      content: delivery.content,
      metadata: {
        deliveryId: delivery.deliveryId,
        nativeSessionId: delivery.nativeSessionId,
        ownerGeneration: delivery.ownerGeneration,
        ownerId: delivery.ownerId,
      },
    });
    expect(settled).toBe(false);

    release?.();
    const response = await responsePromise;
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      deliveryId: delivery.deliveryId,
      outcome: 'accepted_pending',
    });
  });

  test('classifies a notification error after a possible write as unknown', async () => {
    const socketPath = temporarySocket();
    openBridge(socketPath, {
      notify: () =>
        Promise.reject(new Error(`native failure after ${delivery.content}`)),
    });

    const response = await post(socketPath);
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({
      deliveryId: delivery.deliveryId,
      outcome: 'unknown',
    });
    expect(body).not.toContain(delivery.content);
    expect(body).not.toContain('native failure');
  });

  test('enforces a strict bounded delivery envelope', async () => {
    let notifications = 0;
    const socketPath = temporarySocket();
    openBridge(socketPath, {
      notify: () => {
        notifications += 1;
        return Promise.resolve();
      },
    });

    const extraField = await post(socketPath, { ...delivery, extra: true });
    expect(extraField.status).toBe(400);
    expect(await extraField.json()).toEqual({
      outcome: 'rejected',
      reason: 'invalid_request',
    });

    const invalidId = await post(socketPath, {
      ...delivery,
      deliveryId: '../not-an-id',
    });
    expect(invalidId.status).toBe(400);

    const oversizedContent = await post(socketPath, {
      ...delivery,
      content: 'x'.repeat(CLAUDE_CHANNEL_MAX_CONTENT_BYTES + 1),
    });
    expect(oversizedContent.status).toBe(400);

    const oversizedEnvelope = await unixFetch(socketPath, '/v1/deliver', {
      body: 'x'.repeat(CLAUDE_CHANNEL_MAX_REQUEST_BYTES + 1),
      method: 'POST',
    });
    expect(oversizedEnvelope.status).toBe(413);
    expect(notifications).toBe(0);
  });

  test('uses private filesystem modes and removes only its own socket', async () => {
    const socketPath = temporarySocket();
    const bridge = openBridge(socketPath);
    expect(lstatSync(join(socketPath, '..')).mode % 0o1000).toBe(0o700);
    expect(lstatSync(socketPath).mode % 0o1000).toBe(0o600);

    const stopped = await bridge.stop();
    expect(stopped.isOk()).toBe(true);
    expect(() => lstatSync(socketPath)).toThrow();
  });

  test('preserves existing files and symlinks instead of replacing them', () => {
    const filePath = temporarySocket();
    writeFileSync(filePath, 'owned elsewhere', { mode: 0o600 });
    const fileResult = startClaudeChannelBridge({
      authorizeDelivery: () => true,
      isReady: () => true,
      nativeSessionId: delivery.nativeSessionId,
      notify: () => Promise.resolve(),
      ownerGeneration: delivery.ownerGeneration,
      ownerId: delivery.ownerId,
      socketPath: filePath,
    });
    expect(fileResult.isErr()).toBe(true);
    expect(readFileSync(filePath, 'utf-8')).toBe('owned elsewhere');

    const linkPath = temporarySocket();
    const linkTarget = `${linkPath}.target`;
    writeFileSync(linkTarget, 'target', { mode: 0o600 });
    symlinkSync(linkTarget, linkPath);
    const linkResult = startClaudeChannelBridge({
      authorizeDelivery: () => true,
      isReady: () => true,
      nativeSessionId: delivery.nativeSessionId,
      notify: () => Promise.resolve(),
      ownerGeneration: delivery.ownerGeneration,
      ownerId: delivery.ownerId,
      socketPath: linkPath,
    });
    expect(linkResult.isErr()).toBe(true);
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });

  test('refuses to bind beneath a non-private parent directory', () => {
    const socketPath = temporarySocket();
    chmodSync(join(socketPath, '..'), 0o755);

    const result = startClaudeChannelBridge({
      authorizeDelivery: () => true,
      isReady: () => true,
      nativeSessionId: delivery.nativeSessionId,
      notify: () => Promise.resolve(),
      ownerGeneration: delivery.ownerGeneration,
      ownerId: delivery.ownerId,
      socketPath,
    });
    expect(result.isErr()).toBe(true);
    expect(() => lstatSync(socketPath)).toThrow();
  });

  test('does not unlink a replacement raced into the socket path', async () => {
    const socketPath = temporarySocket();
    const bridge = openBridge(socketPath);
    unlinkSync(socketPath);
    writeFileSync(socketPath, 'replacement', { mode: 0o600 });

    const stopped = await bridge.stop();
    expect(stopped.isOk()).toBe(true);
    expect(readFileSync(socketPath, 'utf-8')).toBe('replacement');
  });
});

describe('Claude channel client', () => {
  test('submits over the Unix socket and returns only accepted_pending', async () => {
    const socketPath = temporarySocket();
    openBridge(socketPath);

    const result = await submitClaudeChannel({ ...delivery, socketPath });
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toEqual({
        deliveryId: delivery.deliveryId,
        outcome: 'accepted_pending',
      });
    }
  });

  test('preserves rejected and unknown bridge outcomes without retrying', async () => {
    const socketPath = temporarySocket();
    let notifications = 0;
    openBridge(socketPath, {
      notify: () => {
        notifications += 1;
        return Promise.reject(new Error('write outcome unavailable'));
      },
    });

    const stale = await submitClaudeChannel({
      ...delivery,
      ownerGeneration: delivery.ownerGeneration + 1,
      socketPath,
    });
    expect(stale.isErr() && stale.error.kind).toBe('rejected');
    if (stale.isErr()) {
      expect(stale.error.reason).toBe('stale_owner');
    }
    expect(notifications).toBe(0);

    const unknown = await submitClaudeChannel({ ...delivery, socketPath });
    expect(unknown.isErr() && unknown.error.kind).toBe('unknown');
    expect(notifications).toBe(1);
  });

  test('classifies missing, non-socket, and refused targets as unavailable', async () => {
    const missingPath = temporarySocket();
    const missing = await submitClaudeChannel({
      ...delivery,
      socketPath: missingPath,
    });
    expect(missing.isErr() && missing.error.kind).toBe('unavailable');

    writeFileSync(missingPath, 'not a socket', { mode: 0o600 });
    const notSocket = await submitClaudeChannel({
      ...delivery,
      socketPath: missingPath,
    });
    expect(notSocket.isErr() && notSocket.error.kind).toBe('unavailable');

    unlinkSync(missingPath);
    const server = Bun.serve({
      fetch: () => new Response('unused'),
      unix: missingPath,
    });
    servers.push(server);
    chmodSync(missingPath, 0o600);
    const refused = await submitClaudeChannel(
      { ...delivery, socketPath: missingPath },
      { runner: refusedRunner }
    );
    expect(refused.isErr() && refused.error.kind).toBe('unavailable');
  });

  test('bounds the deadline and treats timeout after attempt as unknown', async () => {
    const socketPath = temporarySocket();
    const server = Bun.serve({
      async fetch() {
        await Bun.sleep(200);
        return Response.json({
          deliveryId: delivery.deliveryId,
          outcome: 'accepted_pending',
        });
      },
      unix: socketPath,
    });
    servers.push(server);
    chmodSync(socketPath, 0o600);

    const startedAt = performance.now();
    const result = await submitClaudeChannel(
      { ...delivery, socketPath },
      { deadlineMs: 20 }
    );
    expect(result.isErr() && result.error.kind).toBe('unknown');
    expect(performance.now() - startedAt).toBeLessThan(150);
  });

  test('treats broken or unbounded responses after an attempt as unknown', async () => {
    const socketPath = temporarySocket();
    const server = Bun.serve({
      fetch: () => new Response('not-json'),
      unix: socketPath,
    });
    servers.push(server);
    chmodSync(socketPath, 0o600);

    const broken = await submitClaudeChannel({ ...delivery, socketPath });
    expect(broken.isErr() && broken.error.kind).toBe('unknown');

    const excessive = await submitClaudeChannel(
      { ...delivery, socketPath },
      { runner: excessiveRunner }
    );
    expect(excessive.isErr() && excessive.error.kind).toBe('unknown');

    const inconsistentRunner: ClaudeChannelClientRunner = () =>
      Promise.resolve(
        Response.json(
          {
            deliveryId: delivery.deliveryId,
            outcome: 'rejected',
            reason: 'stale_owner',
          },
          { status: 202 }
        )
      );
    const inconsistent = await submitClaudeChannel(
      { ...delivery, socketPath },
      { runner: inconsistentRunner }
    );
    expect(inconsistent.isErr() && inconsistent.error.kind).toBe('unknown');
  });

  test('bounds serialized expansion while accepting a maximum inbox body', async () => {
    const socketPath = temporarySocket();
    let attempted = false;
    let requestBytes = 0;
    const runner: ClaudeChannelClientRunner = (_url, init) => {
      attempted = true;
      if (typeof init.body === 'string') {
        requestBytes = Buffer.byteLength(init.body, 'utf-8');
      }
      return Promise.resolve(new Response());
    };
    const server = Bun.serve({
      fetch: () => new Response('unused'),
      unix: socketPath,
    });
    servers.push(server);
    chmodSync(socketPath, 0o600);

    const maximum = await submitClaudeChannel(
      {
        ...delivery,
        content: [
          'Dispatch message 00000000-0000-4000-8000-000000000001',
          '',
          '\u0000'.repeat(64 * 1024),
          '',
          'Use the Dispatch MCP inbox tools to record read or acknowledgement and to reply.',
          'Receiving this channel event does not acknowledge this message.',
        ].join('\n'),
        socketPath,
      },
      { runner }
    );
    expect(maximum.isErr() && maximum.error.kind).toBe('unknown');
    expect(attempted).toBe(true);
    expect(requestBytes).toBeGreaterThan(72 * 1024);
    expect(requestBytes).toBeLessThanOrEqual(CLAUDE_CHANNEL_MAX_REQUEST_BYTES);

    attempted = false;
    const oversized = await submitClaudeChannel(
      {
        ...delivery,
        content: 'x'.repeat(CLAUDE_CHANNEL_MAX_CONTENT_BYTES + 1),
        socketPath,
      },
      { runner }
    );
    expect(oversized.isErr() && oversized.error.kind).toBe('rejected');
    expect(attempted).toBe(false);
  });
});
