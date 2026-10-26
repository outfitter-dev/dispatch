import { Result, trail } from '@ontrails/core';
import { z } from 'zod';

const systemStatusOutput = z.object({
  agentRuntimeAvailable: z.literal(false),
  implementationStatus: z.literal('local-observation'),
  service: z.literal('dispatch-next'),
});

export const systemStatus = trail('system.status', {
  description:
    'Report available local observation capabilities without claiming an active agent runtime',
  examples: [
    {
      expected: {
        agentRuntimeAvailable: false,
        implementationStatus: 'local-observation',
        service: 'dispatch-next',
      },
      input: {},
      name: 'Local observation status',
    },
  ],
  implementation: () =>
    Result.ok({
      agentRuntimeAvailable: false as const,
      implementationStatus: 'local-observation' as const,
      service: 'dispatch-next' as const,
    }),
  input: z.object({}).default({}),
  intent: 'read',
  output: systemStatusOutput,
  permit: 'public',
});
