import * as Trails from '@ontrails/core';
import { z } from 'zod';

import {
  readDispatchConfig,
  resolveWorkspaceSettings,
  workspaceLabelSchema,
  workspaceTuiTabSchema,
} from '../cli/config.js';
import { createRexWorkspaceClient } from '../runtime/rex-client.js';
import { openDispatchTab } from '../runtime/rex-dispatch-tab.js';
import {
  ensureRexWorkspace,
  getOwnedRexWorkspace,
} from '../runtime/rex-workspace.js';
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
  sessionLabel: workspaceLabelSchema
    .optional()
    .describe(
      'Dedicated Rex session label (default: the workspace.sessionLabel setting, then the recorded label, then dispatch)'
    ),
  tuiTab: workspaceTuiTabSchema
    .optional()
    .describe(
      'Set to always to open the labeled Dispatch TUI tab (default: the workspace.tuiTab setting)'
    ),
  windowless: z
    .boolean()
    .optional()
    .describe(
      'Create a new session without a window (default: the workspace.windowless setting)'
    ),
});

type DispatchTabStatus = 'existing' | 'opened' | 'unavailable';

type EnsuredWorkspace = OwnedWorkspace &
  Readonly<{ dispatchTab: DispatchTabStatus | null }>;

export const ensuredWorkspaceSchema = z.object({
  created: z.boolean(),
  dispatchTab: z.enum(['existing', 'opened', 'unavailable']).nullable(),
  hostId: z.string(),
  instanceId: z.string(),
  server: z.string(),
  sessionId: z.string(),
  sessionLabel: z.string(),
  starterBlockId: z.string().nullable(),
  starterWindowId: z.string().nullable(),
});

const ensureImplementation = (
  input: z.infer<typeof workspaceInput>,
  context: Trails.TrailContext
): Trails.Result<EnsuredWorkspace, Trails.TrailsError> => {
  try {
    const config = readDispatchConfig(context.env ?? process.env);
    if (config.isErr()) {
      return config;
    }
    const settings = resolveWorkspaceSettings(config.value);
    const identity = identityStoreResource.from(context);
    const ensured = ensureRexWorkspace(
      identity,
      {
        name: input.name,
        server: input.server,
        sessionLabel:
          input.sessionLabel ?? config.value.workspace?.sessionLabel,
      },
      createRexWorkspaceClient(input.server, {
        windowless: input.windowless ?? settings.windowless,
      })
    );
    if (ensured.isErr()) {
      return ensured;
    }
    const workspace = ensured.value;
    if ((input.tuiTab ?? settings.tuiTab) !== 'always') {
      return Trails.Result.ok({ ...workspace, dispatchTab: null });
    }
    // The session is ready for workers even when its tab cannot open.
    const tab = openDispatchTab(identity, workspace);
    return getOwnedRexWorkspace(identity, workspace.hostId).map((owned) => ({
      ...owned,
      created: workspace.created,
      dispatchTab: tab.isOk() ? tab.value.action : ('unavailable' as const),
    }));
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
  output: ensuredWorkspaceSchema,
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource],
});
