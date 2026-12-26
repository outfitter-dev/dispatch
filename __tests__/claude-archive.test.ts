import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run } from '@ontrails/core';

import { app } from '../src/app.js';
import { createDefaultProviderArchiveRegistry } from '../src/providers/archive.js';
import {
  CLAUDE_ARCHIVE_UNSUPPORTED,
  createClaudeArchiveAdapter,
} from '../src/providers/claude-archive.js';
import { reconcileProviderArchives } from '../src/runtime/conversation-archive.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { agentArchiveOutputSchema } from '../src/trails/agent-archive.js';
import { operatorPermit } from './operator-permit-fixture.js';

const SESSION_ID = '3f6c1b0e-5d8f-4f0a-9a57-1f2f8f1c7a10';
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

/** Every file under a directory with its contents and modification time. */
const snapshot = (directory: string): string[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const { mtimeMs } = statSync(path);
      return entry.isFile()
        ? `${path} ${mtimeMs} ${readFileSync(path, 'utf-8')}`
        : `${path} ${mtimeMs}`;
    })
    .toSorted();

/** A home with a Claude transcript, and a `claude` that records being run. */
const setup = () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-claude-archive-'));
  cleanups.push(() => rmSync(home, { force: true, recursive: true }));
  const project = join(home, '.claude/projects/-work');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(home, '.claude/sessions'));
  writeFileSync(join(project, `${SESSION_ID}.jsonl`), '{"type":"user"}\n');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho ran >> "${home}/ran"\n`, {
    mode: 0o700,
  });
  const before = snapshot(home);
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.PATH = `${bin}:${previous.PATH ?? ''}`;
  cleanups.push(() => {
    process.env.HOME = previous.HOME;
    process.env.PATH = previous.PATH;
  });
  const identity = openIdentityStore(':memory:').unwrap();
  cleanups.push(() => identity.close());
  const host = identity.ensureHost({ name: 'Studio' }).unwrap();
  const { id } = identity
    .registerConversation({
      alias: 'worker',
      hostId: host.id,
      nativeConversationId: SESSION_ID,
      profileKey: 'default',
      provider: 'claude',
    })
    .unwrap().conversation;
  const registry = createDefaultProviderArchiveRegistry({
    HOME: home,
    PATH: process.env.PATH,
  });
  return {
    call: async (action: 'archive' | 'unarchive') => {
      const result = await run(
        app,
        `agent.${action}`,
        { id },
        {
          ctx: { permit: operatorPermit },
          resources: {
            'provider.archive': registry,
            'store.identity': identity,
          },
        }
      );
      return agentArchiveOutputSchema.parse(result.unwrap());
    },
    reconcile: () =>
      reconcileProviderArchives(identity, { env: {}, registry }, host.id),
    unchanged: () => expect(snapshot(home)).toEqual(before),
  };
};

test('archives a Claude agent in Dispatch only and says how to resume it', async () => {
  const context = setup();
  const archived = await context.call('archive');

  expect(archived.changed).toBe(true);
  expect(archived.archivedAt).not.toBeNull();
  expect(archived.providerArchive).toMatchObject({
    status: 'unsupported',
    syncedAt: null,
  });
  expect(archived.providerArchive?.error).toContain(CLAUDE_ARCHIVE_UNSUPPORTED);
  expect(archived.providerArchive?.error).toContain(
    `claude --resume ${SESSION_ID}`
  );

  const again = await context.call('archive');
  expect(again).toEqual({ ...archived, changed: false });
  context.unchanged();
});

test('restores a Claude agent and reports the same unsupported status', async () => {
  const context = setup();
  await context.call('archive');
  const restored = await context.call('unarchive');

  expect(restored).toMatchObject({
    archivedAt: null,
    changed: true,
    providerArchive: { status: 'unsupported' },
  });
  expect(restored.providerArchive?.error).toContain(CLAUDE_ARCHIVE_UNSUPPORTED);
  expect(restored.providerArchive?.error).not.toContain('Restored');
  context.unchanged();
});

test('does not claim a restore when unarchive finds the agent already active', async () => {
  const context = setup();
  const restored = await context.call('unarchive');

  expect(restored).toMatchObject({
    archivedAt: null,
    changed: false,
    providerArchive: { status: 'unsupported' },
  });
  expect(restored.providerArchive?.error).toContain(CLAUDE_ARCHIVE_UNSUPPORTED);
  expect(restored.providerArchive?.error).not.toContain('Restored');
  context.unchanged();
});

test('reconcile leaves an archived Claude agent alone', async () => {
  const context = setup();
  await context.call('archive');

  expect(await context.reconcile()).toMatchObject({
    checked: 0,
    failed: 0,
    skipped: false,
  });
  context.unchanged();
});

test('names no session ID it could not safely put in a command', async () => {
  const outcome = await createClaudeArchiveAdapter().sync({
    action: 'archive',
    conversationId: 'rs_00000000000000000000000001',
    force: false,
    hostId: 'ho_00000000000000000000000001',
    localHost: true,
    nativeKeys: [
      { nativeConversationId: 'a; rm -rf ~', profileKey: 'default' },
    ],
    provider: 'claude',
  });

  expect(outcome).toMatchObject({ status: 'unsupported' });
  expect(JSON.stringify(outcome)).toContain('claude --resume <session-id>');
});

test('does not offer a local resume command for a Claude Project cloud session', async () => {
  const sessionId = 'session_abcdefghijklmnopqrstuv';
  const outcome = await createClaudeArchiveAdapter().sync({
    action: 'archive',
    conversationId: 'rs_00000000000000000000000001',
    force: false,
    hostId: 'ho_00000000000000000000000001',
    localHost: true,
    nativeKeys: [
      { nativeConversationId: sessionId, profileKey: 'claude-project' },
    ],
    provider: 'claude',
  });

  expect(outcome).toMatchObject({ status: 'unsupported' });
  expect(JSON.stringify(outcome)).not.toContain('claude --resume');
  expect(JSON.stringify(outcome)).toContain(`claude --teleport ${sessionId}`);
});
