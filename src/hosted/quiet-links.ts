import { AuthError, trail } from '@ontrails/core';
import type { BasePermit, Result } from '@ontrails/core';
import { z } from 'zod';

import { QUIET_LINK_SCOPE, quietResult } from './quiet-context.js';
import type { QuietInvocation } from './quiet-context.js';
import type { HostedPrincipal } from './auth.js';

const targetSchema = z.strictObject({
  bindingGeneration: z.number().int().positive(),
  conversationId: z.string().min(1).max(256),
  state: z.enum(['active', 'relink_required']),
});
interface LinkTarget {
  readonly bindingGeneration: number;
  readonly conversationId: string;
  readonly state: 'active' | 'relink_required';
}
export interface QuietLinkService {
  authorize: (
    principal: HostedPrincipal,
    marker: string,
    capability: string
  ) => LinkTarget;
  begin: (
    principal: HostedPrincipal,
    marker: string,
    conversationId: string,
    existingCapability?: string
  ) => Promise<{ id: string; delivery: string }>;
  confirm: (
    principal: HostedPrincipal,
    marker: string,
    code: string
  ) => { capability: string; expiresAt: number; target: LinkTarget };
  renew: (
    principal: HostedPrincipal,
    marker: string,
    capability: string
  ) => { expiresAt: number };
}

export type QuietInvocationLookup = (
  permit: BasePermit | undefined
) => Promise<QuietInvocation>;

/** All link credentials travel in protected HTTP metadata rather than tool content. */
export const createQuietLinkTrails = (
  service: QuietLinkService,
  lookup: QuietInvocationLookup
) => ({
  confirm: trail('hosted.session.confirm', {
    description:
      'Confirm the single-use route challenge. The client receives its session credential only in the protected response header',
    async implementation(input, context) {
      const outcome: Result<
        { expiresAt: number; target: z.infer<typeof targetSchema> },
        AuthError
      > = await quietResult(async () => {
        const call = await lookup(context.permit);
        call.reserveCapability();
        const result = service.confirm(
          call.principal,
          call.caller.sessionMarker,
          input.code
        );
        call.setCapability(result.capability);
        return {
          expiresAt: result.expiresAt,
          target: targetSchema.parse({
            bindingGeneration: result.target.bindingGeneration,
            conversationId: result.target.conversationId,
            state: result.target.state,
          }),
        };
      });
      return outcome;
    },
    input: z.strictObject({ code: z.string().min(1).max(256) }),
    intent: 'write',
    output: z.strictObject({
      expiresAt: z.number().finite(),
      target: targetSchema,
    }),
    permit: { scopes: [QUIET_LINK_SCOPE] },
  }),
  link: trail('hosted.session.link', {
    description:
      'Verify a route by sending one enrollment challenge to the selected enrolled conversation',
    async implementation(input, context) {
      const outcome: Result<{ delivery: string; id: string }, AuthError> =
        await quietResult(async () => {
          const call = await lookup(context.permit);
          return service.begin(
            call.principal,
            call.caller.sessionMarker,
            input.conversationId,
            call.capability || undefined
          );
        });
      return outcome;
    },
    input: z.strictObject({ conversationId: z.string().min(1).max(256) }),
    intent: 'write',
    output: z.strictObject({
      delivery: z.string().max(64),
      id: z.string().min(1).max(256),
    }),
    permit: { scopes: [QUIET_LINK_SCOPE] },
  }),
  renew: trail('hosted.session.renew', {
    description:
      'Renew a verified session credential on its unchanged current route without another conversation turn',
    async implementation(_input, context) {
      const outcome: Result<{ expiresAt: number }, AuthError> =
        await quietResult(async () => {
          const call = await lookup(context.permit);
          if (!call.capability) {
            throw new AuthError('A protected session credential is required');
          }
          call.requireSession();
          return service.renew(
            call.principal,
            call.caller.sessionMarker,
            call.capability
          );
        });
      return outcome;
    },
    input: z.strictObject({}),
    intent: 'write',
    output: z.strictObject({ expiresAt: z.number().finite() }),
    permit: { scopes: [QUIET_LINK_SCOPE] },
  }),
});
