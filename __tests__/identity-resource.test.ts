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
    const healthy = await identityStoreResource.health?.(created.value);
    expect(healthy?.isOk()).toBe(true);
    await identityStoreResource.dispose?.(created.value);
    const closed = await identityStoreResource.health?.(created.value);
    expect(closed?.isErr()).toBe(true);
    if (closed?.isErr()) {
      expect(closed.error).toBeInstanceOf(InternalError);
    }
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

    for (const env of [
      { HOME: directory, XDG_STATE_HOME: 'relative-state' },
      { HOME: 'relative-home', XDG_STATE_HOME: '' },
    ]) {
      const relative = await identityStoreResource.create({
        config: undefined,
        cwd: directory,
        env,
        workspaceRoot: directory,
      });
      expect(relative.isErr()).toBe(true);
      if (relative.isErr()) {
        expect(relative.error).toBeInstanceOf(InternalError);
      }
    }
  });

  test('treats empty XDG state as unset and remains stable across cwd changes', async () => {
    const directory = temporaryDirectory();
    const home = join(directory, 'home');
    const expected = join(
      home,
      '.local',
      'state',
      'dispatch-next',
      'dispatch.db'
    );
    const first = await identityStoreResource.create({
      config: undefined,
      cwd: join(directory, 'cwd-one'),
      env: { HOME: home, XDG_STATE_HOME: '' },
      workspaceRoot: directory,
    });
    expect(first.isOk()).toBe(true);
    if (first.isErr()) {
      return;
    }
    const station = first.value.ensureStation({ name: 'Studio' }).unwrap();
    await identityStoreResource.dispose?.(first.value);

    const second = await identityStoreResource.create({
      config: undefined,
      cwd: join(directory, 'cwd-two'),
      env: { HOME: home, XDG_STATE_HOME: '' },
      workspaceRoot: directory,
    });
    expect(second.isOk()).toBe(true);
    if (second.isErr()) {
      return;
    }
    expect(existsSync(expected)).toBe(true);
    expect(second.value.listConversations().unwrap()).toEqual([]);
    expect(second.value.ensureStation({ name: 'Studio' }).unwrap()).toEqual(
      station
    );
    await identityStoreResource.dispose?.(second.value);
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

  test('SQLite inherits private WAL modes before post-open hardening', () => {
    const directory = temporaryDirectory();
    chmodSync(directory, 0o755);
    const path = join(directory, 'wal-probe.sqlite');
    const probe = Bun.spawnSync({
      cmd: [
        process.execPath,
        '-e',
        `
          import { Database } from 'bun:sqlite';
          import { chmodSync, closeSync, openSync, statSync } from 'node:fs';
          const path = process.env.IDENTITY_WAL_PROBE;
          if (path === undefined) throw new Error('missing probe path');
          process.umask(0);
          const descriptor = openSync(path, 'wx+', 0o600);
          closeSync(descriptor);
          chmodSync(path, 0o600);
          const database = new Database(path, { create: false, strict: true });
          database.run('PRAGMA journal_mode = WAL');
          database.run('CREATE TABLE probe(value TEXT) STRICT');
          database.run("INSERT INTO probe(value) VALUES ('identity')");
          const permissions = (file) => statSync(file).mode.toString(8).slice(-3);
          console.log([path, path + '-wal', path + '-shm'].map(permissions).join(','));
          database.close();
        `,
      ],
      env: { ...process.env, IDENTITY_WAL_PROBE: path },
      stderr: 'pipe',
      stdout: 'pipe',
    });
    expect(probe.exitCode).toBe(0);
    expect(new TextDecoder().decode(probe.stderr)).toBe('');
    expect(new TextDecoder().decode(probe.stdout).trim()).toBe('600,600,600');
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

  test('keeps identity health valid when later schema migrations are installed', async () => {
    const store = await identityStoreResource.mock?.();
    expect(store).toBeDefined();
    if (store === undefined) {
      return;
    }
    try {
      store
        .databaseConnection()
        .run(
          "INSERT INTO schema_migrations (version, applied_at) VALUES (2, '2026-10-26T23:00:00.000Z')"
        );
      const health = await identityStoreResource.health?.(store);
      expect(health?.isOk()).toBe(true);
      store
        .databaseConnection()
        .run('DELETE FROM schema_migrations WHERE version = 1');
      const missing = await identityStoreResource.health?.(store);
      expect(missing?.isErr()).toBe(true);
    } finally {
      store.close();
    }
  });

  test('reports an unavailable schema as unhealthy', async () => {
    const store = await identityStoreResource.mock?.();
    expect(store).toBeDefined();
    if (store === undefined) {
      return;
    }
    store.databaseConnection().run('DROP TABLE schema_migrations');
    const health = await identityStoreResource.health?.(store);
    expect(health?.isErr()).toBe(true);
    if (health?.isErr()) {
      expect(health.error).toBeInstanceOf(InternalError);
    }
    store.close();
  });
});
