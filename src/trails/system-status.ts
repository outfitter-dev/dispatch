import { Result, trail } from '@ontrails/core';
import { z } from 'zod';
import { dispatchScopes } from '../permits.js';

const systemStatusOutput = z.object({
  implementationStatus: z.literal('local-messaging'),
  nativeRoutes: z.object({
    claude: z.literal('experimental-session-channel'),
    codex: z.literal('native-queue'),
  }),
  runtimeOwnership: z.literal('external'),
  service: z.literal('dispatch-next'),
});

type SystemStatus = z.infer<typeof systemStatusOutput>;

export const readSystemStatus = (): SystemStatus => ({
  implementationStatus: 'local-messaging',
  nativeRoutes: {
    claude: 'experimental-session-channel',
    codex: 'native-queue',
  },
  runtimeOwnership: 'external',
  service: 'dispatch-next',
});

export const systemStatus = trail('system.status', {
  description:
    'Report implemented local messaging routes without claiming native owner readiness',
  examples: [
    {
      expected: {
        implementationStatus: 'local-messaging',
        nativeRoutes: {
          claude: 'experimental-session-channel',
          codex: 'native-queue',
        },
        runtimeOwnership: 'external',
        service: 'dispatch-next',
      },
      input: {},
      name: 'Implemented local messaging routes',
    },
  ],
  implementation: (): Result<SystemStatus, never> =>
    Result.ok(readSystemStatus()),
  input: z.object({}).default({}),
  intent: 'read',
  output: systemStatusOutput,
  permit: { scopes: [dispatchScopes.read] },
});
