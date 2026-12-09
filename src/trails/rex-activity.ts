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

const station = z.object({
  stationId: z
    .string()
    .regex(/^st_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Station with a Dispatch-owned Rex workspace'),
});
const activityOutput = z.object({
  agents: z.array(rexActivityRow),
  partial: z.boolean(),
});
const jumpInput = station.extend({
  blockId: rexBlockId.describe('Exact pane ID returned by workspace activity'),
  processGeneration: rexProcessGeneration.describe(
    'Process generation returned by workspace activity'
  ),
  processPid: rexProcessId.describe(
    'Process ID returned by workspace activity'
  ),
});

const activity = (
  input: z.infer<typeof station>,
  context: TrailContext
): Result<z.infer<typeof activityOutput>, TrailsError> => {
  try {
    const workspace = getOwnedRexWorkspace(
      identityStoreResource.from(context),
      input.stationId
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
      input.stationId
    );
    if (workspace.isErr()) {
      return workspace;
    }
    const result = createRexActivityClient(workspace.value).jump(input);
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
  description:
    'Read Codex, Claude, and Antigravity OSC 7501 status and redacted OSC 7577 resume corroboration in one Dispatch-owned Rex session',
  implementation: activity,
  input: station,
  intent: 'read',
  meta: { intendedSurface: 'cli-only' },
  output: activityOutput,
  permit: 'public',
  resources: [identityStoreResource],
});

export const runtimeWorkspaceJump = trail('runtime.workspace.jump', {
  description:
    'Explicitly focus an exact live agent pane in its owned Rex session',
  implementation: jump,
  input: jumpInput,
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: rexFocusReceipt,
  permit: 'public',
  resources: [identityStoreResource],
});
