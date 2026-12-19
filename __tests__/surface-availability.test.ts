import { describe, expect, test } from 'bun:test';

import { isTrailAvailableForSurface } from '@ontrails/core';

import { app } from '../src/app.js';
import {
  mcpTrailAllowlist,
  operatorHttpMcpAllowlist,
} from '../src/mcp-boundary.js';

const restricted = app
  .list()
  .filter((trail) => (trail.allowedSurfaces?.length ?? 0) > 0);

describe('trail surface availability', () => {
  test('every MCP allowlist entry is available on MCP', () => {
    for (const id of [...operatorHttpMcpAllowlist, ...mcpTrailAllowlist]) {
      const trail = app.get(id);
      expect(trail).toBeDefined();
      if (trail !== undefined) {
        expect(isTrailAvailableForSurface(trail, 'mcp')).toBe(true);
      }
    }
  });

  test('restricted trails stay off HTTP and keep the CLI', () => {
    expect(restricted.length).toBe(19);
    for (const trail of restricted) {
      expect(isTrailAvailableForSurface(trail, 'cli')).toBe(true);
      expect(isTrailAvailableForSurface(trail, 'http')).toBe(false);
    }
  });

  test('only operator MCP tools add MCP to the CLI', () => {
    const operator = new Set<string>(operatorHttpMcpAllowlist);
    for (const trail of restricted) {
      expect(isTrailAvailableForSurface(trail, 'mcp')).toBe(
        operator.has(trail.id)
      );
    }
  });
});
