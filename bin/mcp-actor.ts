import { surface } from '@ontrails/mcp';

import { actorMessagingApp, createActorMcpBoundary } from '../src/mcp-actor.js';

const boundary = createActorMcpBoundary(process.env);
if (boundary.isErr()) {
  throw boundary.error;
}

await surface(actorMessagingApp, boundary.value);
