import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

import { trail } from '@ontrails/core';
import type { Result } from '@ontrails/core';
import { z } from 'zod';

import { importHookFile } from '../ingress/hook-file.js';
import type { HookFileImportSummary } from '../ingress/hook-file.js';
import { identityStoreResource } from '../services/identity.js';
import { observationStoreFrom } from '../services/observations.js';
import type { ObservationStore } from '../store/observations/store.js';
import { dispatchScopes } from '../permits.js';

export const observationImport = trail('observation.import', {
  description:
    'Import a bounded batch of private native hook metadata into the local timeline',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        path: '/nonexistent-dispatch-next-capture.jsonl',
        provider: 'claude',
      },
      name: 'Missing capture file',
    },
  ],
  implementation: (input, context): Result<HookFileImportSummary, Error> => {
    const identity = identityStoreResource.from(context);
    const host = identity.ensureHost({
      name: input.host,
    });
    if (host.isErr()) {
      return host;
    }
    const observations: Result<ObservationStore, Error> =
      observationStoreFrom(context);
    if (observations.isErr()) {
      return observations;
    }
    return importHookFile(observations.value, {
      hostId: host.value.id,
      key: `hook_${createHash('sha256')
        .update(JSON.stringify([input.provider, input.profile, input.path]))
        .digest('hex')}`,
      path: input.path,
      profileKey: input.profile,
      provider: input.provider,
    });
  },
  input: z.object({
    host: z
      .string()
      .min(1)
      .default('local')
      .describe('Local host name owning the captured native sessions'),
    path: z
      .string()
      .min(1)
      .refine(isAbsolute, 'Capture path must be absolute')
      .describe('Absolute path to a private native hook capture file'),
    profile: z
      .string()
      .min(1)
      .default('default')
      .describe('Explicit native provider profile scope'),
    provider: z
      .enum(['claude', 'codex'])
      .describe('Native provider whose records may be imported'),
  }),
  intent: 'write',
  output: z.object({
    bytesRead: z.number(),
    cursorOffset: z.number(),
    gaps: z.number(),
    generation: z.number(),
    observations: z.number(),
    replayed: z.number(),
    resetReason: z.string().nullable(),
    skipped: z.number(),
    sourceId: z.number(),
    trailingBytes: z.number(),
  }),
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource],
});
