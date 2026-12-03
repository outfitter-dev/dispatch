import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import {
  createClaudeChannelSurface,
  readClaudeChannelSocketEnvironment,
} from '../src/channel/claude.js';
import {
  CLAUDE_DELIVERY_ATTEMPT_SCOPE,
  formatClaudeDeliveryContent,
} from '../src/delivery/claude.js';
import { actorMessagingApp, createActorMcpBoundary } from '../src/mcp-actor.js';
import { submitClaudeChannel } from '../src/providers/claude-channel-client.js';
import { ActorService } from '../src/services/actor.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';
import type { ClaudeChannelNotification } from '../src/channel/claude.js';
import type { BoundActor } from '../src/services/actor.js';
import type { IdentityStore } from '../src/store/identity/store.js';

const directories: string[] = [];
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const ownerActor: BoundActor = {
  actorId: 'rs_00000000000000000000000001',
  generation: 4,
  nativeConversationId: '00000000-0000-4000-8000-000000000001',
  profileKey: 'default',
  provider: 'claude',
};
const rpcResponseSchema = z.object({
  id: z.number().optional(),
  result: z.unknown().optional(),
});
const toolResultSchema = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
});
const senderNativeId = '018f1f04-95d1-7b31-b90f-fdfb913ad650';
const recipientNativeId = '018f1f04-95d1-7b31-b90f-fdfb913ad651';

type ActorFixture = Readonly<{
  identityStore: IdentityStore;
  inboxStore: InboxStore;
  recipientId: string;
  senderId: string;
  stationId: string;
}>;

const prepareActorDatabase = (database: string): ActorFixture => {
  const identityStore = openIdentityStore(database).unwrap();
  const station = identityStore.ensureStation({ name: 'Studio' }).unwrap();
  const sender = identityStore
    .registerConversation({
      alias: 'sender',
      nativeConversationId: senderNativeId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    })
    .unwrap().conversation;
  const recipient = identityStore
    .registerConversation({
      alias: 'recipient',
      nativeConversationId: recipientNativeId,
      profileKey: 'default',
      provider: 'claude',
      stationId: station.id,
    })
    .unwrap().conversation;
  for (const actor of [
    { conversation: sender, nativeConversationId: senderNativeId },
    { conversation: recipient, nativeConversationId: recipientNativeId },
  ]) {
    identityStore
      .bindRuntime({
        authority: 'manage',
        conversationId: actor.conversation.id,
        expectedGeneration: 0,
        nativeConversationId: actor.nativeConversationId,
        profileKey: 'default',
        provider: actor.conversation.provider,
        stationId: station.id,
      })
      .unwrap();
  }
  return {
    identityStore,
    inboxStore: new InboxStore(identityStore),
    recipientId: recipient.id,
    senderId: sender.id,
    stationId: station.id,
  };
};

const temporarySocket = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-claude-surface-'));
  directories.push(directory);
  chmodSync(directory, 0o700);
  return join(directory, 'channel.sock');
};

const unixFetch = (socketPath: string, path: string): Promise<Response> =>
  fetch(`http://localhost${path}`, { unix: socketPath });

const waitForHealth = async (
  socketPath: string,
  expectedStatus: number
): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await unixFetch(socketPath, '/v1/health');
      if (response.status === expectedStatus) {
        return;
      }
    } catch {
      // The subprocess may not have bound its socket yet.
    }
    await Bun.sleep(10);
  }
  throw new Error(`Claude channel did not reach health ${expectedStatus}`);
};

const seedProcessOwner = (
  socketPath: string
): Readonly<Record<string, string>> => {
  const database = join(dirname(socketPath), 'dispatch.sqlite');
  const context = prepareActorDatabase(database);
  context.identityStore.close();
  return {
    DISPATCH_CLAUDE_CHANNEL_SOCKET: socketPath,
    DISPATCH_NEXT_ACTOR_GENERATION: '1',
    DISPATCH_NEXT_ACTOR_ID: context.recipientId,
    DISPATCH_NEXT_ACTOR_NATIVE_ID: recipientNativeId,
    DISPATCH_NEXT_ACTOR_PROFILE: 'default',
    DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
    DISPATCH_NEXT_DB: database,
  };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('Claude MCP channel surface', () => {
  test('becomes ready only after MCP initialization and emits correlated channel notifications', async () => {
    const socketPath = temporarySocket();
    let notification: ClaudeChannelNotification | undefined;
    const created = createClaudeChannelSurface(
      actorMessagingApp,
      {
        actor: ownerActor,
        authorizeActor: () => true,
        authorizeDelivery: () => true,
        include: [],
        socketPath,
      },
      {
        connect: (factory) => {
          const server = factory();
          server.oninitialized?.();
          return Promise.resolve({ close: () => server.close() });
        },
        notify: (_server, event) => {
          notification = event;
          return Promise.resolve();
        },
      }
    ).unwrap();

    const unavailable = await unixFetch(socketPath, '/v1/health');
    expect(unavailable.status).toBe(503);

    const connected = await created.connect();
    expect(connected.isOk()).toBe(true);
    const ready = await unixFetch(socketPath, '/v1/health');
    expect(ready.status).toBe(200);

    const delivered = await submitClaudeChannel({
      content: 'Dispatch message message-1\n\nDo the work.',
      deliveryId: 'attempt-1',
      nativeSessionId: '00000000-0000-4000-8000-000000000001',
      ownerGeneration: 4,
      ownerId: 'rs_00000000000000000000000001',
      socketPath,
    });
    expect(delivered.isOk()).toBe(true);
    expect(notification).toEqual({
      method: 'notifications/claude/channel',
      params: {
        content: 'Dispatch message message-1\n\nDo the work.',
        meta: {
          delivery_id: 'attempt-1',
          native_session_id: '00000000-0000-4000-8000-000000000001',
          owner_generation: '4',
          owner_id: 'rs_00000000000000000000000001',
        },
      },
    });

    created.server.onclose?.();
    const stopped = await created.stop();
    expect(stopped.isOk()).toBe(true);
    expect(() => lstatSync(socketPath)).toThrow();
  });

  test('creates fresh protocol instances and closes the owning stdio handle', async () => {
    const socketPath = temporarySocket();
    let closed = false;
    const created = createClaudeChannelSurface(
      actorMessagingApp,
      {
        actor: ownerActor,
        authorizeActor: () => true,
        authorizeDelivery: () => true,
        include: [],
        socketPath,
      },
      {
        connect: async (factory) => {
          const probe = factory();
          const selected = factory();
          expect(selected).not.toBe(probe);
          probe.onclose?.();
          const unready = await unixFetch(socketPath, '/v1/health');
          expect(unready.status).toBe(503);
          selected.oninitialized?.();
          probe.onclose?.();
          const ready = await unixFetch(socketPath, '/v1/health');
          expect(ready.status).toBe(200);
          return {
            close: () => {
              closed = true;
              return Promise.resolve();
            },
          };
        },
      }
    ).unwrap();
    const connected = await created.connect();
    expect(connected.isOk()).toBe(true);
    const stopped = await created.stop();
    expect(stopped.isOk()).toBe(true);
    expect(closed).toBe(true);
    expect(() => lstatSync(socketPath)).toThrow();
  });

  test('keeps the bridge unready after a failed MCP connection', async () => {
    const socketPath = temporarySocket();
    const created = createClaudeChannelSurface(
      actorMessagingApp,
      {
        actor: ownerActor,
        authorizeActor: () => true,
        authorizeDelivery: () => true,
        include: [],
        socketPath,
      },
      {
        connect: () => Promise.reject(new Error('stdio unavailable')),
      }
    ).unwrap();

    const connected = await created.connect();
    expect(connected.isErr()).toBe(true);
    const health = await unixFetch(socketPath, '/v1/health');
    expect(health.status).toBe(503);
    const stopped = await created.stop();
    expect(stopped.isOk()).toBe(true);
  });

  test('rejects unsupported or unauthorized actors before binding a socket', () => {
    const unsupportedActors: readonly BoundActor[] = [
      { ...ownerActor, provider: 'codex' },
      { ...ownerActor, profileKey: 'work' },
    ];
    for (const actor of unsupportedActors) {
      const socketPath = temporarySocket();
      const created = createClaudeChannelSurface(actorMessagingApp, {
        actor,
        authorizeActor: () => true,
        authorizeDelivery: () => true,
        include: [],
        socketPath,
      });
      expect(created.isErr()).toBe(true);
      expect(() => lstatSync(socketPath)).toThrow();
    }

    const socketPath = temporarySocket();
    const stale = createClaudeChannelSurface(actorMessagingApp, {
      actor: ownerActor,
      authorizeActor: () => false,
      authorizeDelivery: () => true,
      include: [],
      socketPath,
    });
    expect(stale.isErr()).toBe(true);
    expect(() => lstatSync(socketPath)).toThrow();
  });

  test('withdraws readiness before publishing after the bound generation rotates', async () => {
    const socketPath = temporarySocket();
    const context = prepareActorDatabase(':memory:');
    const boundary = createActorMcpBoundary({
      DISPATCH_NEXT_ACTOR_GENERATION: '1',
      DISPATCH_NEXT_ACTOR_ID: context.recipientId,
      DISPATCH_NEXT_ACTOR_NATIVE_ID: recipientNativeId,
      DISPATCH_NEXT_ACTOR_PROFILE: 'default',
      DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
    }).unwrap();
    const actorService = new ActorService(context.identityStore);
    let notifications = 0;
    const created = createClaudeChannelSurface(
      actorMessagingApp,
      {
        actor: boundary.actor,
        authorizeActor: () =>
          actorService.authorizeBoundActor(boundary.actor).isOk(),
        authorizeDelivery: () => true,
        createContext: boundary.createContext,
        include: boundary.include,
        resources: {
          'store.identity': context.identityStore,
        },
        socketPath,
      },
      {
        connect: (factory) => {
          const server = factory();
          server.oninitialized?.();
          return Promise.resolve({ close: () => server.close() });
        },
        notify: () => {
          notifications += 1;
          return Promise.resolve();
        },
      }
    ).unwrap();
    const connected = await created.connect();
    expect(connected.isOk()).toBe(true);
    const healthy = await unixFetch(socketPath, '/v1/health');
    expect(healthy.status).toBe(200);

    context.identityStore
      .bindRuntime({
        authority: 'manage',
        conversationId: context.recipientId,
        expectedGeneration: 1,
        nativeConversationId: recipientNativeId,
        profileKey: 'default',
        provider: 'claude',
        rexBlockId: 'replacement',
        stationId: context.stationId,
      })
      .unwrap();
    const staleHealth = await unixFetch(socketPath, '/v1/health');
    expect(staleHealth.status).toBe(503);
    const delivery = await submitClaudeChannel({
      content: 'Dispatch message message-1\n\nDo the work.',
      deliveryId: 'attempt-1',
      nativeSessionId: boundary.actor.nativeConversationId,
      ownerGeneration: boundary.actor.generation,
      ownerId: boundary.actor.actorId,
      socketPath,
    });
    expect(delivery.isErr() && delivery.error.kind).toBe('rejected');
    expect(notifications).toBe(0);

    await created.stop();
    context.identityStore.close();
  });

  test('exits and removes its socket when the Claude stdio owner disconnects', async () => {
    const socketPath = temporarySocket();
    const child = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: {
        ...process.env,
        ...seedProcessOwner(socketPath),
      },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    await waitForHealth(socketPath, 503);
    child.stdin.write(
      `${JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'claude-channel-test', version: '0.1.0' },
          protocolVersion: '2025-06-18',
        },
      })}\n${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      })}\n`
    );
    await waitForHealth(socketPath, 200);
    child.stdin.end();

    const timeout = Promise.withResolvers<number>();
    const timer = setTimeout(() => timeout.resolve(-1), 2000);
    const exitCode = await Promise.race([child.exited, timeout.promise]);
    clearTimeout(timer);
    if (exitCode === -1) {
      child.kill();
      await child.exited;
    }
    const stderr = await new Response(child.stderr).text();
    await new Response(child.stdout).text();
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(() => lstatSync(socketPath)).toThrow();
  });

  test('becomes ready after declining modern discovery and completing legacy initialization', async () => {
    const socketPath = temporarySocket();
    const child = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: { ...process.env, ...seedProcessOwner(socketPath) },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
      timeout: 3000,
    });
    const stdout = child.stdout.getReader();
    const decoder = new TextDecoder();
    const params = {
      _meta: {
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      },
    };
    try {
      await waitForHealth(socketPath, 503);
      child.stdin.write(
        `${JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'server/discover', params })}\n`
      );
      const discovery = await stdout.read();
      expect(decoder.decode(discovery.value)).toContain('-32601');
      const discovering = await unixFetch(socketPath, '/v1/health');
      expect(discovering.status).toBe(503);
      child.stdin.write(
        `${JSON.stringify({
          id: 2,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'claude-channel-test', version: '0.1.0' },
            protocolVersion: '2025-06-18',
          },
        })}\n`
      );
      const initialization = await stdout.read();
      expect(decoder.decode(initialization.value)).toContain('claude/channel');
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
      await waitForHealth(socketPath, 200);
    } finally {
      child.stdin.end();
      await child.exited;
      stdout.releaseLock();
    }
  });

  test('removes its socket on a controlled process termination', async () => {
    const socketPath = temporarySocket();
    const child = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: {
        ...process.env,
        ...seedProcessOwner(socketPath),
      },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    await waitForHealth(socketPath, 503);
    child.kill('SIGTERM');

    const timeout = Promise.withResolvers<number>();
    const timer = setTimeout(() => timeout.resolve(-1), 2000);
    const exitCode = await Promise.race([child.exited, timeout.promise]);
    clearTimeout(timer);
    if (exitCode === -1) {
      child.kill('SIGKILL');
      await child.exited;
    }
    const stderr = await new Response(child.stderr).text();
    await new Response(child.stdout).text();
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(() => lstatSync(socketPath)).toThrow();
  });

  test('fails process startup for unsupported and stale actor bindings', () => {
    for (const actorEnvironment of [
      {
        DISPATCH_NEXT_ACTOR_PROFILE: 'default',
        DISPATCH_NEXT_ACTOR_PROVIDER: 'codex',
      },
      {
        DISPATCH_NEXT_ACTOR_PROFILE: 'work',
        DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
      },
    ]) {
      const socketPath = temporarySocket();
      const database = join(dirname(socketPath), 'must-not-open.sqlite');
      const result = Bun.spawnSync(['bun', 'bin/claude-channel.ts'], {
        cwd: appRoot,
        env: {
          ...process.env,
          ...actorEnvironment,
          DISPATCH_CLAUDE_CHANNEL_SOCKET: socketPath,
          DISPATCH_NEXT_ACTOR_GENERATION: '1',
          DISPATCH_NEXT_ACTOR_ID: ownerActor.actorId,
          DISPATCH_NEXT_ACTOR_NATIVE_ID: ownerActor.nativeConversationId,
          DISPATCH_NEXT_DB: database,
        },
        stderr: 'pipe',
        stdout: 'pipe',
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toBe(
        'Claude channel environment is invalid.\n'
      );
      expect(existsSync(database)).toBe(false);
      expect(existsSync(socketPath)).toBe(false);
    }

    const socketPath = temporarySocket();
    const environment = seedProcessOwner(socketPath);
    const stale = Bun.spawnSync(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: {
        ...process.env,
        ...environment,
        DISPATCH_NEXT_ACTOR_GENERATION: '2',
      },
      stderr: 'pipe',
      stdout: 'pipe',
    });
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).toBe(
      'Claude channel actor is stale or unauthorized.\n'
    );
    expect(existsSync(socketPath)).toBe(false);
  });

  test('publishes only exact submitting deliveries from the shared ledger', async () => {
    const socketPath = temporarySocket();
    const database = join(dirname(socketPath), 'dispatch.sqlite');
    const context = prepareActorDatabase(database);
    const message = context.inboxStore
      .send({
        activation: 'request_delivery',
        body: 'Publish only this durable request.',
        idempotencyKey: 'authorized-channel-message',
        recipientProvider: 'claude',
        recipientReference: context.recipientId,
        senderActorId: context.senderId,
        stationId: context.stationId,
      })
      .unwrap();
    const attempt = context.inboxStore
      .reserveAttempt({
        idempotencyKey: 'authorized-channel-delivery',
        messageId: message.id,
        scope: CLAUDE_DELIVERY_ATTEMPT_SCOPE,
      })
      .unwrap();
    context.inboxStore.beginSubmission(attempt.id).unwrap();
    context.identityStore.close();

    const child = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: {
        ...process.env,
        DISPATCH_CLAUDE_CHANNEL_SOCKET: socketPath,
        DISPATCH_NEXT_ACTOR_GENERATION: '1',
        DISPATCH_NEXT_ACTOR_ID: context.recipientId,
        DISPATCH_NEXT_ACTOR_NATIVE_ID: recipientNativeId,
        DISPATCH_NEXT_ACTOR_PROFILE: 'default',
        DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
        DISPATCH_NEXT_DB: database,
      },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    await waitForHealth(socketPath, 503);
    child.stdin.write(
      `${JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'claude-ledger-test', version: '0.1.0' },
          protocolVersion: '2025-06-18',
        },
      })}\n${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      })}\n`
    );
    await waitForHealth(socketPath, 200);
    const request = {
      content: formatClaudeDeliveryContent(message),
      deliveryId: attempt.id,
      nativeSessionId: recipientNativeId,
      ownerGeneration: 1,
      ownerId: context.recipientId,
      socketPath,
    };

    const concurrent = await Promise.all([
      submitClaudeChannel(request),
      submitClaudeChannel(request),
    ]);
    expect(concurrent.filter((result) => result.isOk())).toHaveLength(1);
    expect(concurrent.filter((result) => result.isErr())).toHaveLength(1);
    const replay = await submitClaudeChannel(request);
    expect(replay.isErr() && replay.error.kind).toBe('rejected');
    for (const rejectedRequest of [
      { ...request, content: `${request.content}\ntampered` },
      { ...request, deliveryId: 'unknown-attempt' },
    ]) {
      const rejected = await submitClaudeChannel(rejectedRequest);
      expect(rejected.isErr() && rejected.error.kind).toBe('rejected');
      if (rejected.isErr()) {
        expect(rejected.error.reason).toBe('unauthorized_delivery');
      }
    }

    child.kill('SIGTERM');
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe('');
    const stdout = await new Response(child.stdout).text();
    expect(stdout).toContain('notifications/claude/channel');
    expect(stdout).toContain(attempt.id);
    expect(stdout.match(/notifications\/claude\/channel/g)).toHaveLength(1);

    const restarted = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: {
        ...process.env,
        DISPATCH_CLAUDE_CHANNEL_SOCKET: socketPath,
        DISPATCH_NEXT_ACTOR_GENERATION: '1',
        DISPATCH_NEXT_ACTOR_ID: context.recipientId,
        DISPATCH_NEXT_ACTOR_NATIVE_ID: recipientNativeId,
        DISPATCH_NEXT_ACTOR_PROFILE: 'default',
        DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
        DISPATCH_NEXT_DB: database,
      },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    await waitForHealth(socketPath, 503);
    restarted.stdin.write(
      `${JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'claude-replay-test', version: '0.1.0' },
          protocolVersion: '2025-06-18',
        },
      })}\n${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      })}\n`
    );
    await waitForHealth(socketPath, 200);
    const reopenedReplay = await submitClaudeChannel(request);
    expect(reopenedReplay.isErr() && reopenedReplay.error.kind).toBe(
      'rejected'
    );
    restarted.kill('SIGTERM');
    expect(await restarted.exited).toBe(0);
    expect(await new Response(restarted.stderr).text()).toBe('');
    const restartedStdout = await new Response(restarted.stdout).text();
    expect(restartedStdout).not.toContain('notifications/claude/channel');
  });

  test('preserves a live socket when a second owner reports a conflict', async () => {
    const socketPath = temporarySocket();
    const environment = seedProcessOwner(socketPath);
    const owner = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: { ...process.env, ...environment },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    await waitForHealth(socketPath, 503);

    const conflicting = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: { ...process.env, ...environment },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    expect(await conflicting.exited).toBe(1);
    expect(await new Response(conflicting.stderr).text()).toContain(
      'socket path already exists'
    );
    await new Response(conflicting.stdout).text();
    const ownerHealth = await unixFetch(socketPath, '/v1/health');
    expect(ownerHealth.status).toBe(503);

    owner.kill('SIGTERM');
    expect(await owner.exited).toBe(0);
    expect(await new Response(owner.stderr).text()).toBe('');
    await new Response(owner.stdout).text();
    expect(existsSync(socketPath)).toBe(false);
  });

  test('preserves a killed owner socket and recovers on a fresh private path', async () => {
    const staleSocketPath = temporarySocket();
    const environment = seedProcessOwner(staleSocketPath);
    const killed = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: { ...process.env, ...environment },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    await waitForHealth(staleSocketPath, 503);
    killed.kill('SIGKILL');
    await killed.exited;
    await new Response(killed.stderr).text();
    await new Response(killed.stdout).text();
    expect(lstatSync(staleSocketPath).isSocket()).toBe(true);

    const staleRestart = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: { ...process.env, ...environment },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    expect(await staleRestart.exited).toBe(1);
    expect(await new Response(staleRestart.stderr).text()).toContain(
      'fresh private socket path for this owner generation'
    );
    await new Response(staleRestart.stdout).text();
    expect(lstatSync(staleSocketPath).isSocket()).toBe(true);

    const recoverySocketPath = join(
      dirname(staleSocketPath),
      'owner-generation-recovery.sock'
    );
    const recovered = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: {
        ...process.env,
        ...environment,
        DISPATCH_CLAUDE_CHANNEL_SOCKET: recoverySocketPath,
      },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    await waitForHealth(recoverySocketPath, 503);
    expect(lstatSync(staleSocketPath).isSocket()).toBe(true);
    recovered.kill('SIGTERM');
    expect(await recovered.exited).toBe(0);
    expect(await new Response(recovered.stderr).text()).toBe('');
    await new Response(recovered.stdout).text();
    expect(existsSync(recoverySocketPath)).toBe(false);
    expect(lstatSync(staleSocketPath).isSocket()).toBe(true);
  });

  test('serves only the six actor inbox tools from the channel process', async () => {
    const socketPath = temporarySocket();
    const database = join(dirname(socketPath), 'dispatch.sqlite');
    const context = prepareActorDatabase(database);
    const message = context.inboxStore
      .send({
        body: 'Please review the channel composition.',
        idempotencyKey: 'channel-process-message',
        recipientReference: context.recipientId,
        senderActorId: context.senderId,
        stationId: context.stationId,
      })
      .unwrap();
    context.identityStore.close();
    const environment = {
      DISPATCH_CLAUDE_CHANNEL_SOCKET: socketPath,
      DISPATCH_NEXT_ACTOR_GENERATION: '1',
      DISPATCH_NEXT_ACTOR_ID: context.recipientId,
      DISPATCH_NEXT_ACTOR_NATIVE_ID: recipientNativeId,
      DISPATCH_NEXT_ACTOR_PROFILE: 'default',
      DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
      DISPATCH_NEXT_DB: database,
    };
    const child = Bun.spawn(['bun', 'bin/claude-channel.ts'], {
      cwd: appRoot,
      env: { ...process.env, ...environment },
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    const requests = [
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'claude-channel-test', version: '0.1.0' },
          protocolVersion: '2025-06-18',
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { id: 2, jsonrpc: '2.0', method: 'tools/list', params: {} },
      {
        id: 3,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { messageId: message.id },
          name: 'dispatch_next_message_ack',
        },
      },
      {
        id: 4,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: {
            body: 'Reviewed through the channel.',
            idempotencyKey: 'channel-process-reply',
            messageId: message.id,
          },
          name: 'dispatch_next_message_reply',
        },
      },
      {
        id: 5,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: {},
          name: 'dispatch_next_agent_authorize',
        },
      },
    ];
    child.stdin.write(
      `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`
    );
    child.stdin.end();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const responses = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => rpcResponseSchema.parse(JSON.parse(line)));
    const result = (id: number): unknown =>
      responses.find((response) => response.id === id)?.result;
    const tools = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(result(2));
    expect(tools.tools.map((tool) => tool.name).toSorted()).toEqual([
      'dispatch_next_inbox_list',
      'dispatch_next_message_ack',
      'dispatch_next_message_read',
      'dispatch_next_message_reply',
      'dispatch_next_message_send',
      'dispatch_next_message_show',
    ]);
    expect(toolResultSchema.parse(result(3)).isError).not.toBe(true);
    expect(toolResultSchema.parse(result(4)).isError).not.toBe(true);
    expect(toolResultSchema.parse(result(5)).isError).toBe(true);

    const identity = openIdentityStore(database).unwrap();
    const inbox = new InboxStore(identity);
    expect(
      inbox
        .listFacts(message.id)
        .unwrap()
        .map((fact) => ({
          actorId: fact.actorId,
          factType: fact.factType,
          provenance: fact.provenance,
        }))
    ).toEqual([
      {
        actorId: context.recipientId,
        factType: 'ack',
        provenance: {
          kind: 'native_tool',
          reference: `actor-mcp:${context.recipientId}:claude:${recipientNativeId}:generation:1`,
        },
      },
      {
        actorId: context.recipientId,
        factType: 'reply',
        provenance: {
          kind: 'native_tool',
          reference: `actor-mcp:${context.recipientId}:claude:${recipientNativeId}:generation:1`,
        },
      },
    ]);
    identity.close();
  });

  test('parses only the separate channel socket environment', () => {
    expect(
      readClaudeChannelSocketEnvironment({
        DISPATCH_CLAUDE_CHANNEL_SOCKET: '/private/channel.sock',
      }).unwrap()
    ).toEqual({ socketPath: '/private/channel.sock' });
    expect(readClaudeChannelSocketEnvironment({}).isErr()).toBe(true);
  });
});
