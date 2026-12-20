import { createTrailContext, resolveTrailsOverlays } from '@ontrails/core';
import { surface } from '@ontrails/mcp';

import * as appModule from '../src/app.js';
import { mcpTrailAllowlist } from '../src/mcp-boundary.js';
import { localOperatorPermit } from '../src/permits.js';

const { app } = appModule;
const overlays = resolveTrailsOverlays(appModule, '../src/app.js');

await surface(app, {
  createContext: () =>
    createTrailContext({ permit: localOperatorPermit('dispatch-mcp') }),
  include: mcpTrailAllowlist,
  overlays,
});
