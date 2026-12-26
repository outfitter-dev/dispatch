import { ConflictError, Result, trail } from '@ontrails/core';
import type { TrailContext, TrailsError } from '@ontrails/core';
import { z } from 'zod';

import { createRexActivityClient } from '../runtime/rex-activity-client.js';
import {
  rexActivityRow,
  rexBlockId,
  rexFocusReceipt,
  rexProcessGeneration,
  rexProcessId,
} from '../runtime/rex-activity.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import { identityStoreResource } from '../services/identity.js';
import { internalError } from '../store/identity/errors.js';
import { dispatchScopes } from '../permits.js';

const host = z.object({
  hostId: z
    .string()
    .regex(/^(ho|st)_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Host with a Dispatch-owned Rex workspace'),
});
const activityOutput = z.object({
  agents: z.array(rexActivityRow),
  partial: z.boolean(),
});
const jumpInput = host.extend({
  blockId: rexBlockId.describe('Exact pane ID returned by workspace activity'),
  processGeneration: rexProcessGeneration.describe(
    'Process generation returned by workspace activity'
  ),
  processPid: rexProcessId.describe(
    'Process ID returned by workspace activity'
  ),
});

const activity = (
  input: z.infer<typeof host>,
  context: TrailContext
): Result<z.infer<typeof activityOutput>, TrailsError> => {
  try {
    const workspace = getOwnedRexWorkspace(
      identityStoreResource.from(context),
      input.hostId
    );
    if (workspace.isErr()) {
      return workspace;
    }
    const result = createRexActivityClient(workspace.value).activity();
    return result === null
      ? Result.err(
          new ConflictError(
            'Rex workspace changed during inspection. Refresh the roster.'
          )
        )
      : Result.ok(result);
  } catch (error) {
    return Result.err(
      internalError(
        'Could not inspect agent activity in the owned Rex session',
        error
      )
    );
  }
};

const jump = (
  input: z.infer<typeof jumpInput>,
  context: TrailContext
): Result<z.infer<typeof rexFocusReceipt>, TrailsError> => {
  try {
    const workspace = getOwnedRexWorkspace(
      identityStoreResource.from(context),
      input.hostId
    );
    if (workspace.isErr()) {
      return workspace;
    }
    const result = createRexActivityClient(workspace.value).jump(input);
    if (result === 'windowless') {
      return Result.err(
        new ConflictError(
          'This agent runs without a window, so there is no pane to jump to. Attach its block first.'
        )
      );
    }
    return result === null
      ? Result.err(
          new ConflictError(
            'The agent pane or process changed. Refresh the roster before jumping.'
          )
        )
      : Result.ok(result);
  } catch (error) {
    return Result.err(
      internalError('Could not verify the focused agent pane', error)
    );
  }
};

export const runtimeWorkspaceActivity = trail('runtime.workspace.activity', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'Read Codex, Claude, and Antigravity OSC 7501 status and redacted OSC 7577 resume corroboration in one Dispatch-owned Rex session',
  implementation: activity,
  input: host,
  intent: 'read',
  output: activityOutput,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});

export const runtimeWorkspaceJump = trail('runtime.workspace.jump', {
  allowedSurfaces: ['cli'],
  description:
    'Explicitly focus an exact live agent pane in its owned Rex session',
  implementation: jump,
  input: jumpInput,
  intent: 'write',
  output: rexFocusReceipt,
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource],
});
