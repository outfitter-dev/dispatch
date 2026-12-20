import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { createRexWorkspaceClient } from '../runtime/rex-client.js';
import { ensureRexWorkspace } from '../runtime/rex-workspace.js';
import type { OwnedWorkspace } from '../runtime/rex-workspace.js';
import { identityStoreResource } from '../services/identity.js';
import { internalError } from '../store/identity/errors.js';
import { dispatchScopes } from '../permits.js';

const workspaceInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .default('local')
    .describe('Local host name'),
  server: z
    .string()
    .startsWith('unix:///')
    .min(9)
    .refine((value) => !value.includes('\0'))
    .describe('Explicit local Rex Unix socket URL'),
  sessionLabel: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,39}$/)
    .default('dispatch')
    .describe('Dedicated Rex session label'),
});

const ensureImplementation = (
  input: z.infer<typeof workspaceInput>,
  context: Trails.TrailContext
): Trails.Result<OwnedWorkspace, Trails.TrailsError> => {
  try {
    return ensureRexWorkspace(
      identityStoreResource.from(context),
      input,
      createRexWorkspaceClient(input.server)
    );
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not open explicit local Rex client', error)
    );
  }
};

export const runtimeWorkspaceEnsure = Trails.trail('runtime.workspace.ensure', {
  allowedSurfaces: ['cli'],
  description:
    'Create or verify the dedicated Dispatch-owned Rex session on one local host',
  idempotent: true,
  implementation: ensureImplementation,
  input: workspaceInput,
  intent: 'write',
  output: z.object({
    created: z.boolean(),
    hostId: z.string(),
    instanceId: z.string(),
    server: z.string(),
    sessionId: z.string(),
    sessionLabel: z.string(),
    starterBlockId: z.string(),
    starterWindowId: z.string(),
  }),
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource],
});
