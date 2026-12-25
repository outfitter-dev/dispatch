import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Trails from '@ontrails/core';

import { registerAgent } from '../src/admin/store.js';
import { ProviderArchiveRegistry } from '../src/providers/archive.js';
import type { ConversationArchiver } from '../src/runtime/conversation-archive.js';
import { archiveConversation } from '../src/runtime/conversation-archive.js';
import { launchManagedAgent } from '../src/runtime/managed-launch.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { codexThreadId, ensureTestWorkspace } from './worker-daemon-fixture.js';

const archiver: ConversationArchiver = {
  env: {},
  registry: new ProviderArchiveRegistry(),
};

/**
 * Launches an agent while a second connection, standing in for another
 * process, archives it at the moment Rex is creating the block.
 */
const launchWhileArchiving = async (force: boolean) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-archive-launch-'));
  const path = join(stateDir, 'identity.db');
  const identity = openIdentityStore(path).unwrap();
  const other = openIdentityStore(path).unwrap();
  try {
    const workspace = ensureTestWorkspace(identity);
    const agent = registerAgent(identity, {
      hostId: workspace.hostId,
      nativeSessionId: codexThreadId(),
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
    const conversationId = agent.canonicalConversationId;
    let archive: Promise<
      Trails.Result<{ changed: boolean }, Trails.TrailsError>
    > | null = null;
    const launched = launchManagedAgent(
      identity,
      {
        ...agent,
        confirm: true,
        cwd: '/tmp/dispatch-test',
        expectedGeneration: 0,
        idempotencyKey: 'launch-1',
        operatorReference: 'test-operator',
        workspace,
      },
      {
        launch: () => {
          archive = archiveConversation(other, archiver, {
            conversationId,
            force,
            syncProvider: false,
          });
          return {
            blockId: 'block:agent',
            processGeneration: 'generation-1',
            processPid: 123,
            windowId: 'window:agent',
          };
        },
        verify: () => true,
      }
    );
    const archived = await (archive ??
      Promise.resolve(
        Trails.Result.err(new Trails.InternalError('archive never ran'))
      ));
    const binding = identity.currentBinding(conversationId).unwrap();
    return {
      archived,
      isArchived: identity.isConversationArchived(conversationId),
      launched,
      live: binding !== null && binding.endedAt === null,
    };
  } finally {
    other.close();
    identity.close();
    rmSync(stateDir, { force: true, recursive: true });
  }
};

describe('Archiving an agent while it is being launched', () => {
  test('an unforced archive is refused and the launch completes', async () => {
    const outcome = await launchWhileArchiving(false);
    expect(outcome.archived.isErr()).toBe(true);
    expect(outcome.archived.isErr() && outcome.archived.error).toBeInstanceOf(
      Trails.ConflictError
    );
    expect(outcome.launched.isOk()).toBe(true);
    expect(outcome.isArchived).toBe(false);
    expect(outcome.live).toBe(true);
  });

  test('a forced archive stands and the launch is held instead of bound', async () => {
    const outcome = await launchWhileArchiving(true);
    expect(outcome.archived.isOk()).toBe(true);
    expect(outcome.launched.isErr()).toBe(true);
    expect(outcome.isArchived).toBe(true);
    expect(outcome.live).toBe(false);
  });
});
