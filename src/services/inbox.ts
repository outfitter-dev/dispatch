import type { TrailContext } from '@ontrails/core';
import * as Trails from '@ontrails/core';

import { identityStoreResource } from './identity.js';
import { createInboxStore } from '../store/inbox/store.js';
import type { InboxStore } from '../store/inbox/store.js';
import type { IdentityStore } from '../store/identity/store.js';

export type InboxServices = Readonly<{
  identityStore: IdentityStore;
  inboxStore: InboxStore;
}>;

const inboxStores = new WeakMap<IdentityStore, InboxStore>();

export const createInboxServices = (
  identityStore: IdentityStore
): Trails.Result<InboxServices, Trails.InternalError> => {
  const existing = inboxStores.get(identityStore);
  if (existing !== undefined) {
    return Trails.Result.ok({ identityStore, inboxStore: existing });
  }
  const created = createInboxStore(identityStore);
  if (created.isErr()) {
    return created;
  }
  inboxStores.set(identityStore, created.value);
  return Trails.Result.ok({ identityStore, inboxStore: created.value });
};

/** Resolve messaging state from the already-qualified identity resource. */
export const inboxServicesFrom = (
  context: TrailContext
): Trails.Result<InboxServices, Trails.InternalError> =>
  createInboxServices(identityStoreResource.from(context));
