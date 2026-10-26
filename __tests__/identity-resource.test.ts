import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InternalError } from '@ontrails/core';

import { identityStoreResource } from '../src/services/identity.js';

const directories: string[] = [];

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-identity-resource-'));
  directories.push(directory);
  return directory;
};

const permissions = (path: string): string =>
  lstatSync(path).mode.toString(8).slice(-3);

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('identity store resource', () => {
  test('opens the configured database lazily and disposes it', async () => {
    const directory = temporaryDirectory();
    const path = join(directory, 'nested', 'dispatch.sqlite');
    expect(existsSync(path)).toBe(false);

    const created = await identityStoreResource.create({
      config: undefined,
      cwd: directory,
      env: { DISPATCH_NEXT_DB: path },
      workspaceRoot: directory,
    });
    expect(created.isOk()).toBe(true);
    if (created.isErr()) {
      return;
    }
    expect(existsSync(path)).toBe(true);
    expect(created.value.ensureStation({ name: 'Studio' }).isOk()).toBe(true);
    await identityStoreResource.dispose?.(created.value);
  });

  test('uses XDG state storage and rejects a relative override', async () => {
    const directory = temporaryDirectory();
    const created = await identityStoreResource.create({
      config: undefined,
      cwd: directory,
      env: { XDG_STATE_HOME: directory },
      workspaceRoot: directory,
    });
    expect(created.isOk()).toBe(true);
    if (created.isOk()) {
      expect(existsSync(join(directory, 'dispatch-next', 'dispatch.db'))).toBe(
        true
      );
      await identityStoreResource.dispose?.(created.value);
    }

    const invalid = await identityStoreResource.create({
      config: undefined,
      cwd: directory,
      env: { DISPATCH_NEXT_DB: 'relative.sqlite' },
      workspaceRoot: directory,
    });
    expect(invalid.isErr()).toBe(true);
    if (invalid.isErr()) {
      expect(invalid.error).toBeInstanceOf(InternalError);
    }
  });

  test('keeps a configured database private in an existing shared directory', async () => {
    const directory = temporaryDirectory();
    chmodSync(directory, 0o755);
    const path = join(directory, 'dispatch.sqlite');
    const created = await identityStoreResource.create({
      config: undefined,
      cwd: directory,
      env: { DISPATCH_NEXT_DB: path },
      workspaceRoot: directory,
    });
    expect(created.isOk()).toBe(true);
    if (created.isErr()) {
      return;
    }
    created.value.ensureStation({ name: 'Studio' }).unwrap();
    expect(permissions(path)).toBe('600');
    for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
      if (existsSync(sidecar)) {
        expect(permissions(sidecar)).toBe('600');
      }
    }
    expect(permissions(directory)).toBe('755');
    await identityStoreResource.dispose?.(created.value);
  });

  test('refuses to open a configured database through a file symlink', async () => {
    const directory = temporaryDirectory();
    const target = join(directory, 'target.sqlite');
    writeFileSync(target, '');
    const link = join(directory, 'dispatch.sqlite');
    symlinkSync(target, link);

    const created = await identityStoreResource.create({
      config: undefined,
      cwd: directory,
      env: { DISPATCH_NEXT_DB: link },
      workspaceRoot: directory,
    });
    expect(created.isErr()).toBe(true);
    if (created.isErr()) {
      expect(created.error).toBeInstanceOf(InternalError);
    }
  });

  test('provides an isolated in-memory mock', async () => {
    const store = await identityStoreResource.mock?.();
    expect(store).toBeDefined();
    if (store === undefined) {
      return;
    }
    expect(store.ensureStation({ name: 'Mock' }).isOk()).toBe(true);
    store.close();
  });
});
