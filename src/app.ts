import { topo } from '@ontrails/core';
import { z } from 'zod';

import * as systemStatus from './trails/system-status.js';

export const app = topo('dispatch-next', systemStatus);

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
