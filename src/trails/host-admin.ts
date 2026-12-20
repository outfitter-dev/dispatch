import { trail } from '@ontrails/core';
import type { Result, TrailContext } from '@ontrails/core';
import { z } from 'zod';

import { identityStoreResource } from '../services/identity.js';
import type { Host } from '../store/identity/types.js';
import { dispatchScopes } from '../permits.js';

const hostEnsureInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .default('local')
    .describe('Local host name containing 1-80 characters'),
});

type HostEnsureInput = z.infer<typeof hostEnsureInput>;

const hostOutput = z.object({
  createdAt: z.string(),
  id: z.string().regex(/^(ho|st)_[0-7][0-9a-hjkmnp-tv-z]{25}$/),
  name: z.string(),
});

const ensureImplementation = (
  input: HostEnsureInput,
  context: TrailContext
): Result<Host, Error> =>
  identityStoreResource.from(context).ensureHost({ name: input.name });

export const hostEnsure = trail('host.ensure', {
  allowedSurfaces: ['cli'],
  description:
    'Create or return one canonical local host identity without discovery or native I/O',
  examples: [
    {
      expectedMatch: { name: 'local' },
      input: {},
      name: 'Ensure the default local host',
    },
  ],
  idempotent: true,
  implementation: ensureImplementation,
  input: hostEnsureInput,
  intent: 'write',
  output: hostOutput,
  permit: { scopes: [dispatchScopes.admin] },
  resources: [identityStoreResource],
});
