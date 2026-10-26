import { trail } from '@ontrails/core';
import type { Result, TrailContext } from '@ontrails/core';
import { z } from 'zod';

import { identityStoreResource } from '../services/identity.js';
import type { Station } from '../store/identity/types.js';

const stationEnsureInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .default('local')
    .describe('Local station name containing 1-80 characters'),
});

type StationEnsureInput = z.infer<typeof stationEnsureInput>;

const stationOutput = z.object({
  createdAt: z.string(),
  id: z.string().regex(/^st_[0-7][0-9a-hjkmnp-tv-z]{25}$/),
  name: z.string(),
});

const ensureImplementation = (
  input: StationEnsureInput,
  context: TrailContext
): Result<Station, Error> =>
  identityStoreResource.from(context).ensureStation({ name: input.name });

export const stationEnsure = trail('station.ensure', {
  description:
    'Create or return one canonical local station identity without discovery or native I/O',
  examples: [
    {
      expectedMatch: { name: 'local' },
      input: {},
      name: 'Ensure the default local station',
    },
  ],
  idempotent: true,
  implementation: ensureImplementation,
  input: stationEnsureInput,
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: stationOutput,
  permit: 'public',
  resources: [identityStoreResource],
});
