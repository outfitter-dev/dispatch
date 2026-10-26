import { Result, trail } from '@ontrails/core';
import { z } from 'zod';

const systemStatusOutput = z.object({
  agentRuntimeAvailable: z.literal(false),
  implementationStatus: z.literal('foundation-only'),
  service: z.literal('dispatch-next'),
});

export const systemStatus = trail('system.status', {
  description:
    'Report the Dispatch Next scaffold state without claiming an agent runtime is available',
  examples: [
    {
      expected: {
        agentRuntimeAvailable: false,
        implementationStatus: 'foundation-only',
        service: 'dispatch-next',
      },
      input: {},
      name: 'Foundation status',
    },
  ],
  implementation: () =>
    Result.ok({
      agentRuntimeAvailable: false as const,
      implementationStatus: 'foundation-only' as const,
      service: 'dispatch-next' as const,
    }),
  input: z.object({}).default({}),
  intent: 'read',
  output: systemStatusOutput,
  permit: 'public',
});
