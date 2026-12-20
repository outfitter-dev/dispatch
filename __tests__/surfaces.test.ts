import { describe, expect, test } from 'bun:test';

import { deriveToolName } from '@ontrails/mcp';
import { createCliHarness } from '@ontrails/testing/cli';
import { createMcpHarness } from '@ontrails/testing/mcp';

import { app } from '../src/app.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { systemStatus } from '../src/trails/system-status.js';
import { agentList } from '../src/trails/agent-read.js';
import { operatorPermit } from './operator-permit-fixture.js';

const expectedStatus = {
  implementationStatus: 'local-messaging',
  nativeRoutes: {
    claude: 'experimental-session-channel',
    codex: 'native-queue',
  },
  runtimeOwnership: 'external',
  service: 'dispatch-next',
} as const;

describe('system.status surface parity', () => {
  test('returns the same implemented-route status through CLI and MCP', async () => {
    const cli = createCliHarness({
      ctx: { permit: operatorPermit },
      graph: app,
    });
    const mcp = createMcpHarness({
      extra: { permit: operatorPermit },
      graph: app,
    });

    const cliResult = await cli.run('system status');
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

describe('inspection surface parity', () => {
  test('returns the same empty bounded inventory through CLI and MCP', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const resources = { 'store.identity': identity };
    try {
      const cli = createCliHarness({
        ctx: { permit: operatorPermit },
        graph: app,
        resources,
      });
      const mcp = createMcpHarness({
        extra: { permit: operatorPermit },
        graph: app,
        resources,
      });
      const cliResult = await cli.run('agent list --limit 5');
      const mcpResult = await mcp.callTool(
        deriveToolName(app.name, agentList.id),
        { limit: 5 }
      );

      expect(cliResult.exitCode).toBe(0);
      const expected = { agents: [], nextCursor: null };
      expect(cliResult.json).toEqual(expected);
      expect(mcpResult.isError).toBe(false);
      expect(mcpResult.structuredContent).toEqual(expected);
    } finally {
      identity.close();
    }
  });
});
