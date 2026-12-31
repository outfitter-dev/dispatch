import { Result, SURFACE_KEY, ValidationError, trail } from '@ontrails/core';

import { readDispatchConfig } from '../cli/config.js';

import {
  notifyInput,
  notifyRequest,
  subscriptionSchema,
} from '../events/notification-contract.js';
import { notifySession } from '../events/subscriptions.js';
import { dispatchScopes } from '../permits.js';
import { identityStoreResource } from '../services/identity.js';

export const sessionNotify = trail('session.notify', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'Subscribe a local session to notify an enrolled Claude Project thread, report explicit completion, show status or cancel. A stopped turn alone does not complete a task.',
  implementation: (input, context) => {
    if (context.dryRun && input.action !== 'show') {
      return Result.err(
        new ValidationError(
          'Session notifications cannot be changed in dry-run mode. Use show to inspect a subscription.'
        )
      );
    }
    const parsed = notifyRequest.safeParse(input);
    if (!parsed.success) {
      return Result.err(
        new ValidationError(
          'Subscribe needs sourceId, targetId, name and confirm. Complete needs sourceId, operationKey and result. Use only fields for the selected action.'
        )
      );
    }
    const env = { ...context.env };
    if (
      context.extensions?.[SURFACE_KEY] === 'cli' &&
      ![
        env.DISPATCH_HOST_ID,
        env.DISPATCH_STATION_ID,
        env.DISPATCH_HOST_NAME,
        env.DISPATCH_STATION_NAME,
      ].some((value) => value?.trim())
    ) {
      const configured = readDispatchConfig(env);
      if (configured.isErr()) {
        return configured;
      }
      env.DISPATCH_HOST_NAME = configured.value.hostName;
    }
    return notifySession(identityStoreResource.from(context), env, parsed.data);
  },
  input: notifyInput,
  intent: 'write',
  output: subscriptionSchema,
  permit: { scopes: [dispatchScopes.runtime] },
  resources: [identityStoreResource],
});
