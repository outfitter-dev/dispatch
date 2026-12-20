import { PermissionError, Result, SURFACE_KEY, trail } from '@ontrails/core';
import { z } from 'zod';
import {
  claudeProjectEnrollmentSchema,
  claudeProjectTargetSchema,
  enrollClaudeProjectTarget,
  getClaudeProjectTarget,
} from '../delivery/claude-project-targets.js';
import { identityStoreResource } from '../services/identity.js';
import { dispatchScopes } from '../permits.js';

export const claudeProjectEnroll = trail('runtime.claude-project.enroll', {
  allowedSurfaces: ['cli'],
  description:
    'Explicitly enroll or relink a Claude project route and managed binding generation',
  implementation: (input, context) =>
    context.extensions?.[SURFACE_KEY] === 'mcp'
      ? Result.err(new PermissionError('Claude project enrollment is CLI-only'))
      : enrollClaudeProjectTarget(identityStoreResource.from(context), input),
  input: z
    .object({
      ...claudeProjectEnrollmentSchema.shape,
      confirm: z.boolean().refine((value) => value, {
        error: 'Explicit operator confirmation must be true',
      }),
    })
    .refine(
      (i) =>
        i.role === 'thread'
          ? i.threadId !== undefined
          : i.threadId === undefined,
      { message: 'Thread ID is required only for thread routes' }
    ),
  intent: 'write',
  output: claudeProjectTargetSchema,
  permit: { scopes: [dispatchScopes.admin] },
  resources: [identityStoreResource],
});
export const claudeProjectShow = trail('runtime.claude-project.show', {
  allowedSurfaces: ['cli'],
  description:
    'Inspect the enrolled route and explicit relink hold outside the provider conversation',
  implementation: (input, context) =>
    context.extensions?.[SURFACE_KEY] === 'mcp'
      ? Result.err(
          new PermissionError('Claude project route inspection is CLI-only')
        )
      : getClaudeProjectTarget(
          identityStoreResource.from(context),
          input.conversationId
        ),
  input: z.object({
    conversationId: z.string().regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/),
  }),
  intent: 'read',
  output: claudeProjectTargetSchema,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});
