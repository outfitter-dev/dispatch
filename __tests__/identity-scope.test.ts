import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openIdentityStoreScope } from '../src/services/identity.js';

const directories: string[] = [];

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-identity-scope-'));
  directories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('identity store scope', () => {
  test('opens the store through createResources and drains it', async () => {
    const directory = temporaryDirectory();
    const env = { DISPATCH_NEXT_DB: join(directory, 'dispatch.sqlite') };
    const opened = await openIdentityStoreScope({ cwd: directory, env });
    expect(opened.isOk()).toBe(true);
    if (opened.isErr()) {
      return;
    }
    const { identity } = opened.value;
    expect(identity.ensureHost({ name: 'Studio' }).isOk()).toBe(true);
    expect(identity.health().isOk()).toBe(true);

    const drained = await opened.value.drain();
    expect(drained.isOk()).toBe(true);
    expect(identity.health().isErr()).toBe(true);
  });

  test('a scope opened after a drain gets a fresh, open store', async () => {
    const directory = temporaryDirectory();
    const env = { DISPATCH_NEXT_DB: join(directory, 'dispatch.sqlite') };
    const firstOpened = await openIdentityStoreScope({ cwd: directory, env });
    const first = firstOpened.unwrap();
    const firstDrained = await first.drain();
    expect(firstDrained.isOk()).toBe(true);

    const secondOpened = await openIdentityStoreScope({ cwd: directory, env });
    const second = secondOpened.unwrap();
    expect(second.identity).not.toBe(first.identity);
    expect(second.identity.health().isOk()).toBe(true);
    expect(second.identity.ensureHost({ name: 'Studio' }).isOk()).toBe(true);
    const secondDrained = await second.drain();
    expect(secondDrained.isOk()).toBe(true);
  });

  test('reports an invalid store path as an error', async () => {
    const directory = temporaryDirectory();
    const opened = await openIdentityStoreScope({
      cwd: directory,
      env: { DISPATCH_NEXT_DB: 'relative.sqlite' },
    });
    expect(opened.isErr()).toBe(true);
  });
});
