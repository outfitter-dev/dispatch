import { Database } from 'bun:sqlite';
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';

import { configuredHostSchema } from '../../src/hosted/configured-host.js';
import { defaultIdentityStoreDependencies } from '../../src/store/identity/database.js';
import { IdentityStore } from '../../src/store/identity/store.js';

const privateFile = (path: string, create = false) => {
  const parent = statSync(dirname(path));
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid?.() ||
    parent.mode % 0o100 !== 0
  ) {
    throw new Error('private_directory_required');
  }
  const flags =
    constants.O_NOFOLLOW +
    constants.O_NONBLOCK +
    (create
      ? constants.O_RDWR + constants.O_CREAT + constants.O_EXCL
      : constants.O_RDONLY);
  const descriptor = openSync(path, flags, 0o600);
  try {
    const file = fstatSync(descriptor);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== process.getuid?.() ||
      file.mode % 0o1000 !== 0o600
    ) {
      throw new Error('private_file_required');
    }
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
};

// Bun can pass the spawning process's original environment to a provider
// even after deleting a JS environment entry. Never put this bearer there.
export const takeHostToken = () => {
  if (process.env.DISPATCH_HOSTED_HOST_TOKEN !== undefined) {
    return null;
  }
  const file = fstatSync(0);
  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    file.uid !== process.getuid?.() ||
    file.mode % 0o1000 !== 0o600 ||
    file.size < 1 ||
    file.size > 4090
  ) {
    return null;
  }
  const token = readFileSync(0, 'utf-8').trim();
  return /^[!-~]{1,4089}$/.test(token) ? token : null;
};

export const readConfiguration = () => {
  const path = process.env.DISPATCH_HOSTED_CONFIG;
  if (!path || !isAbsolute(path)) {
    throw new Error('configuration_required');
  }
  const descriptor = privateFile(path);
  try {
    if (fstatSync(descriptor).size > 1_048_576) {
      throw new Error('invalid_configuration');
    }
    const absolute = z.string().refine(isAbsolute);
    const configuration = z
      .strictObject({
        controlPath: absolute,
        host: configuredHostSchema,
        identityPath: absolute,
      })
      .parse(JSON.parse(readFileSync(descriptor, 'utf-8')));
    if (configuration.controlPath === configuration.identityPath) {
      throw new Error('independent_control_required');
    }
    return configuration;
  } finally {
    closeSync(descriptor);
  }
};

export const openPrivateDatabase = (path: string, create = false) => {
  closeSync(privateFile(path, create));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      closeSync(privateFile(path + suffix));
    } catch (error) {
      if (
        !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        throw error;
      }
    }
  }
  const db = new Database(path, { create: false, strict: true });
  db.run('PRAGMA foreign_keys=ON');
  db.run('PRAGMA busy_timeout=1000');
  return db;
};

// Normal identity startup may create or migrate a database. This operator
// entry point only attaches to an existing, already initialized identity.
export const openStationIdentity = (path: string) => {
  const identity = new IdentityStore(
    openPrivateDatabase(path),
    defaultIdentityStoreDependencies
  );
  try {
    identity.health().unwrap();
    return identity;
  } catch (error) {
    identity.close();
    throw error;
  }
};
