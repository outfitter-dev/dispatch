import { Result, SURFACE_KEY } from '@ontrails/core';
import type { TrailContext, TrailsError } from '@ontrails/core';

import { readDispatchConfig } from '../cli/config.js';

// The operator endpoint already binds the trusted host. Only CLI callers
// without a host selector may fall back to their private configuration.
export const localHostEnv = (
  context: TrailContext
): Result<Record<string, string | undefined>, TrailsError> => {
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
  return Result.ok(env);
};
