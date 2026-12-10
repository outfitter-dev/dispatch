import { surface } from '@ontrails/mcp';

import {
  actorMessagingApp,
  createActorMcpBoundary,
  createManagedActorMcpBoundary,
} from '../src/mcp-actor.js';

if (
  process.env.DISPATCH_NEXT_ACTOR_ID ||
  !process.env.DISPATCH_NEXT_LAUNCH_TOKEN
) {
  const boundary = createActorMcpBoundary(process.env);
  if (boundary.isErr()) {
    throw boundary.error;
  }
  await surface(actorMessagingApp, boundary.value);
} else {
  await surface(actorMessagingApp, createManagedActorMcpBoundary(process.env));
}
