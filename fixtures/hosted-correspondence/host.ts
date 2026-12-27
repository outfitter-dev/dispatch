import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

import {
  configuredHostSchema,
  startConfiguredCorrespondenceHost,
} from '../../src/hosted/configured-host.js';
import { openIdentityStore } from '../../src/store/identity/store.js';

const path = process.env.DISPATCH_HOSTED_CONFIG;
const token = process.env.DISPATCH_HOSTED_HOST_TOKEN;
if (!path || !isAbsolute(path) || !token) {
  throw new Error(
    'Set a private absolute DISPATCH_HOSTED_CONFIG path and DISPATCH_HOSTED_HOST_TOKEN'
  );
}
const descriptor = openSync(path, constants.O_RDONLY + constants.O_NOFOLLOW);
let input: unknown;
try {
  const file = fstatSync(descriptor);
  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    file.uid !== process.getuid?.() ||
    file.mode % 0o1000 !== 0o600 ||
    file.size > 1_048_576
  ) {
    throw new Error(
      'Host configuration must be a private regular file owned by you'
    );
  }
  input = JSON.parse(readFileSync(descriptor, 'utf-8')) as unknown;
} finally {
  closeSync(descriptor);
}
const configuration = z
  .strictObject({
    host: configuredHostSchema,
    identityPath: z.string().refine(isAbsolute),
  })
  .parse(input);
const identity = openIdentityStore(configuration.identityPath).unwrap();
try {
  const host = await startConfiguredCorrespondenceHost({
    configuration: configuration.host,
    identity,
    replay: process.env.DISPATCH_HOSTED_REPLAY === '1',
    token,
  });
  const shutdown = Promise.withResolvers<null>();
  process.once('SIGINT', () => shutdown.resolve(null));
  process.once('SIGTERM', () => shutdown.resolve(null));
  console.log(
    JSON.stringify({ hostId: configuration.host.host.hostId, state: 'started' })
  );
  await shutdown.promise;
  await host.stop();
} finally {
  identity.close();
}
