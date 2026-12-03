import { topo } from '@ontrails/core';
import { z } from 'zod';

import * as identityResources from './services/identity.js';
import * as observationImport from './trails/observation-import.js';
import * as systemStatus from './trails/system-status.js';

export const app = topo(
  'dispatch-next',
  systemStatus,
  identityResources,
  observationImport
);

export const trailsOverlays = [
  {
    derive: () => ({
      scaffoldVersion: '0.2.4',
      schemaVersion: 1,
      template: 'custom',
    }),
    namespace: 'scaffold',
    schema: z.object({
      scaffoldVersion: z.string(),
      schemaVersion: z.literal(1),
      template: z.literal('custom'),
    }),
  },
];
