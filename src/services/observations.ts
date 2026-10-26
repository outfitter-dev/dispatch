import { InternalError, Result } from '@ontrails/core';
import type { TrailContext } from '@ontrails/core';

import { ObservationStore } from '../store/observations/store.js';
import { identityStoreResource } from './identity.js';

/** Domain repositories share the identity resource's single SQLite connection. */
export const observationStoreFrom = (context: TrailContext) => {
  try {
    return Result.ok(new ObservationStore(identityStoreResource.from(context)));
  } catch {
    return Result.err(new InternalError('Could not prepare observation store'));
  }
};
