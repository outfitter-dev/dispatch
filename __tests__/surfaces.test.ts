import { describe, expect, test } from 'bun:test';

import { deriveToolName } from '@ontrails/mcp';
import { createCliHarness } from '@ontrails/testing/cli';
import { createMcpHarness } from '@ontrails/testing/mcp';

import { app } from '../src/app.js';
import { systemStatus } from '../src/trails/system-status.js';

const expectedStatus = {
  agentRuntimeAvailable: false,
  implementationStatus: 'foundation-only',
  service: 'dispatch-next',
} as const;

describe('system.status surface parity', () => {
  test('returns the same foundation-only status through CLI and MCP', async () => {
    const cli = createCliHarness({ graph: app });
    const mcp = createMcpHarness({ graph: app });

    const cliResult = await cli.run('system status --output json');
    const mcpResult = await mcp.callTool(
      deriveToolName(app.name, systemStatus.id),
      {}
    );

    expect(cliResult.exitCode).toBe(0);
    expect(cliResult.json).toEqual(expectedStatus);
    expect(cliResult.stderr).toBe('');
    expect(mcpResult.isError).toBe(false);
    expect(mcpResult.structuredContent).toEqual(expectedStatus);
  });
});
