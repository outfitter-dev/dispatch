import { afterEach, expect, test } from 'bun:test';
import { Result, executeTrail, SURFACE_KEY } from '@ontrails/core';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messageDeliver } from '../src/trails/message-deliver.js';
import { claudeProjectEnroll } from '../src/trails/claude-project.js';
import { identityStoreResource } from '../src/services/identity.js';
import { attemptSchema } from '../src/messaging/schemas.js';
import { submitClaudeProject } from '../src/providers/claude-project.js';
import {
  enrollClaudeProjectTarget,
  getClaudeProjectTarget,
  holdClaudeProjectTarget,
} from '../src/delivery/claude-project-targets.js';
import { deliverClaudeProjectMessage } from '../src/delivery/claude-project.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { createInboxStore } from '../src/store/inbox/store.js';
import type { IdentityStore } from '../src/store/identity/store.js';
import { operatorPermit } from './operator-permit-fixture.js';

const stores: IdentityStore[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) {
    s.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});
const native = 'session_0000000000000000000001';
const project = 'chan_0000000000000000000001';
const fixture = (
  role: 'coordinator' | 'thread' = 'thread',
  path = ':memory:'
) => {
  const identity = openIdentityStore(path).unwrap();
  stores.push(identity);
  const host = identity.ensureHost({ name: 'test' }).unwrap();
  const target = enrollClaudeProjectTarget(identity, {
    hostId: host.id,
    nativeSessionId: native,
    projectId: project,
    role,
    ...(role === 'thread'
      ? { threadId: 'cmsg_00000000000000000000010000000000000000000001' }
      : {}),
    expectedGeneration: 0,
    operatorReference: 'test/enroll',
  }).unwrap();
  const sender = identity
    .registerConversation({
      hostId: host.id,
      nativeConversationId: 'sender',
      profileKey: 'default',
      provider: 'codex',
    })
    .unwrap().conversation;
  const inbox = createInboxStore(identity).unwrap();
  const message = inbox
    .send({
      activation: 'request_delivery',
      body: 'synthetic body',
      hostId: host.id,
      idempotencyKey: 'send-one',
      recipientReference: target.conversationId,
      senderActorId: sender.id,
    })
    .unwrap();
  return { host, identity, inbox, message, target };
};

test('native cloud receipt must name the frozen session and never means ACK', async () => {
  let argv: readonly string[] = [];
  let stdin: string | undefined;
  const result = await submitClaudeProject(
    {
      claudePath: '/usr/bin/true',
      message: '--version\n--mcp-config synthetic',
      nativeSessionId: native,
    },
    (request) => {
      ({ argv, stdin } = request);
      return Promise.resolve({
        exitCode: 0,
        stderr: '',
        stderrTruncated: false,
        stdout: JSON.stringify({
          ok: true,
          session_id: native,
          url: `https://claude.ai/code/${native}`,
        }),
        stdoutTruncated: false,
        timedOut: false,
      });
    }
  );
  expect(result.unwrap()).toEqual({
    nativeSessionId: native,
    status: 'accepted_pending',
  });
  expect(argv).toEqual([
    '/usr/bin/true',
    '-p',
    '--cloud',
    native,
    '--output-format',
    'json',
  ]);
  expect(stdin).toBe('--version\n--mcp-config synthetic');
  const wrong = await submitClaudeProject(
    { claudePath: '/usr/bin/true', message: 'body', nativeSessionId: native },
    () =>
      Promise.resolve({
        exitCode: 0,
        stderr: '',
        stderrTruncated: false,
        stdout: JSON.stringify({
          ok: true,
          session_id: 'session_0000000000000000000002',
        }),
        stdoutTruncated: false,
        timedOut: false,
      })
  );
  expect(wrong.unwrap().status).toBe('unknown');
});

test('attempt is durable before I/O and retries return the same accepted receipt', async () => {
  const f = fixture();
  let calls = 0;
  const submit = () => {
    calls += 1;
    expect(f.inbox.listAttempts(f.message.id).unwrap()[0]?.status).toBe(
      'submitting'
    );
    return Promise.resolve(
      Result.ok({
        nativeSessionId: native,
        status: 'accepted_pending' as const,
      })
    );
  };
  const input = {
    claudePath: '/usr/bin/true',
    idempotencyKey: 'delivery',
    identity: f.identity,
    inbox: f.inbox,
    localHostId: f.host.id,
    messageId: f.message.id,
    submit,
  };
  const firstResult = await deliverClaudeProjectMessage(input);
  const first = firstResult.unwrap();
  expect(first.status).toBe('accepted_pending');
  const repeated = await deliverClaudeProjectMessage(input);
  expect(repeated.unwrap().id).toBe(first.id);
  expect(calls).toBe(1);
  expect(f.inbox.listFacts(f.message.id).unwrap()).toEqual([]);
});

test('unknown native result holds fresh keys against blind resend', async () => {
  const f = fixture();
  let calls = 0;
  const submit = () => {
    calls += 1;
    return Promise.resolve(Result.ok({ status: 'unknown' as const }));
  };
  const input = {
    claudePath: '/usr/bin/true',
    idempotencyKey: 'delivery',
    identity: f.identity,
    inbox: f.inbox,
    localHostId: f.host.id,
    messageId: f.message.id,
    submit,
  };
  const first = await deliverClaudeProjectMessage(input);
  expect(first.unwrap().status).toBe('unknown');
  const retry = await deliverClaudeProjectMessage({
    ...input,
    idempotencyKey: 'another',
  });
  expect(retry.isErr()).toBe(true);
  expect(calls).toBe(1);
});

test('coordinator changes require explicit relink without rewriting the old message', async () => {
  const f = fixture('coordinator');
  let calls = 0;
  const next = 'session_0000000000000000000002';
  const input = {
    claudePath: '/usr/bin/true',
    idempotencyKey: 'delivery',
    identity: f.identity,
    inbox: f.inbox,
    localHostId: f.host.id,
    messageId: f.message.id,
    resolveCoordinator: () => Promise.resolve(next),
    submit: () => {
      calls += 1;
      return Promise.resolve(Result.ok({ status: 'unknown' as const }));
    },
  };
  const held = await deliverClaudeProjectMessage(input);
  expect(held.isErr()).toBe(true);
  expect(
    getClaudeProjectTarget(f.identity, f.target.conversationId).unwrap().state
  ).toBe('relink_required');
  expect(calls).toBe(0);
  const relink = enrollClaudeProjectTarget(f.identity, {
    conversationId: f.target.conversationId,
    expectedGeneration: f.target.bindingGeneration,
    hostId: f.host.id,
    nativeSessionId: next,
    operatorReference: 'test/relink',
    projectId: project,
    role: 'coordinator',
  }).unwrap();
  expect(relink.bindingGeneration).toBeGreaterThan(f.target.bindingGeneration);
  const stale = await deliverClaudeProjectMessage({
    ...input,
    resolveCoordinator: () => Promise.resolve(next),
  });
  expect(stale.isErr()).toBe(true);
  expect(
    f.inbox.getMessage(f.message.id).unwrap().recipientNativeConversationId
  ).toBe(native);
  const nextMessage = f.inbox
    .send({
      activation: 'request_delivery',
      body: 'replacement body',
      hostId: f.host.id,
      idempotencyKey: 'new-after-relink',
      recipientReference: f.target.conversationId,
      senderActorId: f.message.senderActorId,
    })
    .unwrap();
  expect(nextMessage.recipientNativeConversationId).toBe(next);
  expect(nextMessage.recipientBindingGeneration).toBe(relink.bindingGeneration);
  const delivered = await deliverClaudeProjectMessage({
    ...input,
    idempotencyKey: 'new-delivery',
    messageId: nextMessage.id,
    submit: () =>
      Promise.resolve(
        Result.ok({
          nativeSessionId: next,
          status: 'accepted_pending' as const,
        })
      ),
  });
  expect(delivered.unwrap().status).toBe('accepted_pending');
});

test('unavailable current coordinator resolver persists a relink hold', async () => {
  const f = fixture('coordinator');
  const result = await deliverClaudeProjectMessage({
    claudePath: '/usr/bin/true',
    idempotencyKey: 'held',
    identity: f.identity,
    inbox: f.inbox,
    localHostId: f.host.id,
    messageId: f.message.id,
  });
  expect(result.isErr()).toBe(true);
  expect(
    getClaudeProjectTarget(f.identity, f.target.conversationId).unwrap().state
  ).toBe('relink_required');
});

test('thread enrollment refuses native replacement and stale operator generations', () => {
  const f = fixture();
  const input = {
    conversationId: f.target.conversationId,
    expectedGeneration: f.target.bindingGeneration,
    hostId: f.host.id,
    nativeSessionId: 'session_0000000000000000000002',
    operatorReference: 'test/relink',
    projectId: project,
    role: 'thread' as const,
    threadId: f.target.threadId ?? '',
  };
  expect(enrollClaudeProjectTarget(f.identity, input).isErr()).toBe(true);
  expect(
    getClaudeProjectTarget(f.identity, f.target.conversationId).unwrap()
  ).toEqual(f.target);
  expect(
    enrollClaudeProjectTarget(f.identity, {
      ...input,
      expectedGeneration: 0,
      nativeSessionId: native,
    }).isErr()
  ).toBe(true);
});

test('coordinator is revalidated after the asynchronous resolver returns', async () => {
  const f = fixture('coordinator');
  let calls = 0;
  const result = await deliverClaudeProjectMessage({
    claudePath: '/usr/bin/true',
    idempotencyKey: 'raced',
    identity: f.identity,
    inbox: f.inbox,
    localHostId: f.host.id,
    messageId: f.message.id,
    resolveCoordinator: () => {
      holdClaudeProjectTarget(f.identity, f.target).unwrap();
      return Promise.resolve(native);
    },
    submit: () => {
      calls += 1;
      return Promise.resolve(Result.ok({ status: 'unknown' as const }));
    },
  });
  expect(result.isErr()).toBe(true);
  expect(calls).toBe(0);
});

test('normal message.deliver entry point selects the enrolled native cloud profile', async () => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-cloud-command-'));
  directories.push(directory);
  const executable = join(directory, 'claude');
  writeFileSync(
    executable,
    `#!/bin/sh\nprintf '%s' '{"ok":true,"session_id":"${native}"}'\n`,
    { mode: 0o700 }
  );
  const delivered = await executeTrail(
    messageDeliver,
    {
      actorId: f.message.senderActorId,
      idempotencyKey: 'surface',
      localHostId: f.host.id,
      messageId: f.message.id,
      operatorReference: 'test/surface',
    },
    {
      ctx: {
        env: { DISPATCH_CLAUDE_PATH: executable },
        permit: operatorPermit,
      },
      resources: { [identityStoreResource.id]: f.identity },
    }
  );
  expect(attemptSchema.parse(delivered.unwrap()).status).toBe(
    'accepted_pending'
  );
  const repeated = await executeTrail(
    messageDeliver,
    {
      actorId: f.message.senderActorId,
      idempotencyKey: 'surface',
      localHostId: f.host.id,
      messageId: f.message.id,
      operatorReference: 'test/surface',
    },
    {
      ctx: {
        env: { DISPATCH_CLAUDE_PATH: '/missing/claude' },
        permit: operatorPermit,
      },
      resources: { [identityStoreResource.id]: f.identity },
    }
  );
  expect(repeated.unwrap()).toEqual(delivered.unwrap());
});

test('enrollment cannot be called through the MCP surface', async () => {
  const f = fixture();
  const result = await executeTrail(
    claudeProjectEnroll,
    {
      confirm: true,
      conversationId: f.target.conversationId,
      expectedGeneration: f.target.bindingGeneration,
      hostId: f.host.id,
      nativeSessionId: native,
      operatorReference: 'test/mcp',
      projectId: project,
      role: 'thread',
      threadId: f.target.threadId ?? '',
    },
    {
      ctx: { extensions: { [SURFACE_KEY]: 'mcp' }, permit: operatorPermit },
      resources: { [identityStoreResource.id]: f.identity },
    }
  );
  expect(result.isErr()).toBe(true);
  expect(
    getClaudeProjectTarget(f.identity, f.target.conversationId).unwrap()
  ).toEqual(f.target);
});

test('unknown receipts and enrolled routes survive database reopen', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-cloud-reopen-'));
  directories.push(directory);
  const path = join(directory, 'dispatch.sqlite');
  const f = fixture('thread', path);
  const first = await deliverClaudeProjectMessage({
    claudePath: '/missing/claude',
    idempotencyKey: 'reopen',
    identity: f.identity,
    inbox: f.inbox,
    localHostId: f.host.id,
    messageId: f.message.id,
    submit: () => Promise.resolve(Result.ok({ status: 'unknown' as const })),
  });
  expect(first.unwrap().status).toBe('unknown');
  stores.splice(stores.indexOf(f.identity), 1);
  f.identity.close();
  const reopened = openIdentityStore(path).unwrap();
  stores.push(reopened);
  expect(
    getClaudeProjectTarget(reopened, f.target.conversationId).unwrap()
  ).toEqual(f.target);
  const replay = await deliverClaudeProjectMessage({
    claudePath: '/missing/claude',
    idempotencyKey: 'reopen',
    identity: reopened,
    inbox: createInboxStore(reopened).unwrap(),
    localHostId: f.host.id,
    messageId: f.message.id,
  });
  expect(replay.unwrap()).toEqual(first.unwrap());
});

test('route hold and submission claim serialize across database connections', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-cloud-claim-'));
  directories.push(directory);
  const path = join(directory, 'dispatch.sqlite');
  const f = fixture('coordinator', path);
  const other = openIdentityStore(path).unwrap();
  stores.push(other);
  other.databaseConnection().exec('PRAGMA busy_timeout=1');
  const begin = f.inbox.beginSubmission.bind(f.inbox);
  let concurrentHoldBlocked = false;
  let calls = 0;
  f.inbox.beginSubmission = (id) => {
    concurrentHoldBlocked = holdClaudeProjectTarget(other, f.target).isErr();
    return begin(id);
  };
  const result = await deliverClaudeProjectMessage({
    claudePath: '/usr/bin/true',
    idempotencyKey: 'atomic-claim',
    identity: f.identity,
    inbox: f.inbox,
    localHostId: f.host.id,
    messageId: f.message.id,
    resolveCoordinator: () => Promise.resolve(native),
    submit: () => {
      calls += 1;
      return Promise.resolve(
        Result.ok({
          nativeSessionId: native,
          status: 'accepted_pending' as const,
        })
      );
    },
  });
  expect(concurrentHoldBlocked).toBe(true);
  expect(result.unwrap().status).toBe('accepted_pending');
  expect(calls).toBe(1);
  holdClaudeProjectTarget(other, f.target).unwrap();
  expect(
    getClaudeProjectTarget(f.identity, f.target.conversationId).unwrap().state
  ).toBe('relink_required');
});
