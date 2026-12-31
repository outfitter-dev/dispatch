import { Result, trail } from '@ontrails/core';

import { dispatchScopes } from '../permits.js';
import { usageInput, usageOutput } from '../usage/contract.js';
import { usageReaderResource } from '../usage/reader.js';

export const systemUsage = trail('system.usage', {
  allowedSurfaces: ['cli', 'mcp'],
  description:
    'Report remaining Claude and Codex allowances from existing local observations. Stale and unavailable windows have no current estimate.',
  examples: [
    {
      expectedMatch: { partial: true },
      input: {},
      name: 'No local allowance observations',
    },
  ],
  implementation: (input, context) =>
    Result.ok(usageReaderResource.from(context)(input.provider)),
  input: usageInput,
  intent: 'read',
  output: usageOutput,
  permit: { scopes: [dispatchScopes.read] },
  resources: [usageReaderResource],
});
