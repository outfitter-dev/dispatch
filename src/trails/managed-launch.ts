import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { launchManagedAgent } from '../runtime/managed-launch.js';
import type { ManagedLaunchReceipt } from '../runtime/managed-launch.js';
import { createRexManagedLaunchClient } from '../runtime/rex-managed-launch.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import { identityStoreResource } from '../services/identity.js';
import { internalError } from '../store/identity/errors.js';
import { dispatchScopes } from '../permits.js';

const input = z.object({
  canonicalConversationId: z
    .string()
    .regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Exact registered logical conversation to resume'),
  confirm: z
    .boolean()
    .refine((value) => value, {
      error: 'Explicit operator confirmation must be true',
    })
    .describe('Confirm authority to launch this exact native conversation'),
  cwd: z
    .string()
    .startsWith('/')
    .refine((value) => !value.includes('\0'))
    .describe('Absolute local working directory for the native harness'),
  expectedGeneration: z
    .number()
    .int()
    .nonnegative()
    .describe('Current binding generation for compare-and-set fencing'),
  hostId: z
    .string()
    .regex(/^(ho|st)_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Exact host with an existing Dispatch-owned Rex workspace'),
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe(
      'Stable local launch key, reused when inspecting a repeated call'
    ),
  nativeSessionId: z
    .string()
    .uuid()
    .describe('Independently verified native conversation UUID to resume'),
  operatorReference: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Reference to the operator approval for this launch'),
  placement: z
    .enum(['window', 'detached', 'float'])
    .default('window')
    .describe(
      'Initial Rex placement: window (new tab), detached (headless block), or float (minimized floating layer)'
    ),
  profileKey: z
    .literal('default')
    .default('default')
    .describe('Verified local native profile'),
  provider: z
    .enum(['claude', 'codex'])
    .describe('Native harness that owns this conversation'),
});

const implementation = (
  request: z.infer<typeof input>,
  context: Trails.TrailContext
): Trails.Result<ManagedLaunchReceipt, Trails.TrailsError> => {
  try {
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.hostId);
    if (workspace.isErr()) {
      return workspace;
    }
    return launchManagedAgent(
      identity,
      { ...request, workspace: workspace.value },
      createRexManagedLaunchClient(workspace.value.server)
    );
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not launch the selected native conversation', error)
    );
  }
};

export const runtimeAgentLaunch = Trails.trail('runtime.agent.launch', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'Resume one exact registered native conversation in its host’s owned Rex workspace',
  idempotent: true,
  implementation,
  input,
  intent: 'write',
  output: z.object({
    canonicalConversationId: z.string(),
    created: z.boolean(),
    cwd: z.string(),
    generation: z.number().int().positive(),
    hostId: z.string(),
    nativeSessionId: z.string(),
    profileKey: z.string(),
    provider: z.enum(['claude', 'codex']),
    runtime: z.object({
      blockId: z.string(),
      cliVersion: z.string().optional(),
      layerId: z.string().nullable().optional(),
      placement: z.enum(['window', 'detached', 'float']).optional(),
      processGeneration: z.string(),
      processPid: z.number().int().positive(),
      windowId: z.string().nullable(),
    }),
    workspace: z.object({
      hostId: z.string(),
      instanceId: z.string(),
      server: z.string(),
      sessionId: z.string(),
      sessionLabel: z.string(),
      starterBlockId: z.string().nullable(),
      starterWindowId: z.string().nullable(),
    }),
  }),
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource],
});
