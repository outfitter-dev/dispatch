import { surface } from '@ontrails/mcp';

import { actorMessagingApp, createActorMcpBoundary } from '../src/mcp-actor.js';
import { identityStoreResource } from '../src/services/identity.js';
import type { IdentityStore } from '../src/store/identity/store.js';

let openedIdentity: IdentityStore | undefined;
if (
  !process.env.DISPATCH_NEXT_ACTOR_ID &&
  process.env.DISPATCH_NEXT_LAUNCH_TOKEN
) {
  const cwd = process.cwd();
  const opened = await identityStoreResource.create({
    config: undefined,
    cwd,
    env: process.env,
    workspaceRoot: cwd,
  });
  if (opened.isOk()) {
    openedIdentity = opened.value;
  }
}

try {
  const boundary = createActorMcpBoundary(process.env, {
    identity: openedIdentity,
  });
  if (boundary.isErr()) {
    throw boundary.error;
  }
  await surface(actorMessagingApp, boundary.value);
} finally {
  if (openedIdentity !== undefined) {
    await identityStoreResource.dispose?.(openedIdentity);
  }
}
