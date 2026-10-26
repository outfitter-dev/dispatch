import { resolveTrailsOverlays } from '@ontrails/adapter-kit';
import { surface } from '@ontrails/mcp';

import * as appModule from '../src/app.js';
import { mcpTrailAllowlist } from '../src/mcp-boundary.js';

const { app } = appModule;
const overlays = resolveTrailsOverlays(appModule, '../src/app.js');

await surface(app, { include: mcpTrailAllowlist, overlays });
