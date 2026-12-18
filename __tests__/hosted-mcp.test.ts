import { describe, expect, test } from 'bun:test';
import { deriveMcpToolName, run } from '@ontrails/core';
import {
  createHostedInventory,
  hostedPrincipalPermit,
} from '../src/hosted/inventory.js';
import { createHostedMcp } from '../src/hosted/mcp.js';

const principal = {
  actorId: 'a',
  audience: 'https://dispatch.example/mcp',
  expiresAt: Date.now() + 60_000,
  grantId: 'grant',
  issuer: 'https://issuer.example',
  scopes: ['dispatch:inventory:read'],
  tenantId: 'tenant',
};
const rows = [
  {
    actorId: 'a',
    grantId: 'grant',
    id: 'one',
    label: 'synthetic one',
    state: 'available' as const,
    tenantId: 'tenant',
  },
  {
    actorId: 'b',
    grantId: 'grant',
    id: 'two',
    label: 'private sibling',
    state: 'available' as const,
    tenantId: 'tenant',
  },
  {
    actorId: 'a',
    grantId: 'grant',
    id: 'three',
    label: 'other tenant',
    state: 'available' as const,
    tenantId: 'other',
  },
  {
    actorId: 'a',
    grantId: 'revoked',
    id: 'four',
    label: 'other grant',
    state: 'available' as const,
    tenantId: 'tenant',
  },
];
const parse = async (response: Response) => {
  const body = await response.text();
  const data = body.split('\n').findLast((line) => line.startsWith('data:'));
  return JSON.parse(data === undefined ? body : data.slice(5));
};
const post = (name: string, args: unknown, token = 'token') =>
  new Request(principal.audience, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { arguments: args, name },
    }),
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    method: 'POST',
  });

describe('hosted inventory MCP', () => {
  test('filters list, direct IDs and cursors by tenant, grant and actor', async () => {
    const graph = createHostedInventory(() => rows);
    const context = { permit: hostedPrincipalPermit(principal) };
    const listed = await run(
      graph,
      'hosted.inventory.list',
      {},
      { ctx: context }
    );
    expect(listed.unwrap()).toEqual({
      entries: [{ id: 'one', label: 'synthetic one', state: 'available' }],
      nextCursor: null,
    });
    for (const id of ['two', 'three', 'four', 'missing']) {
      const direct = await run(
        graph,
        'hosted.inventory.get',
        { id },
        { ctx: context }
      );
      const cursor = await run(
        graph,
        'hosted.inventory.list',
        { after: id },
        { ctx: context }
      );
      expect(direct.isErr()).toBe(true);
      expect(cursor.isErr()).toBe(true);
    }
  });
  test('protects discovery and serves schemas derived from the same authored graph', async () => {
    let active = true;
    const mcp = createHostedMcp({
      audience: principal.audience,
      inventory: () => rows,
      issuer: principal.issuer,
      verifyAccessToken: (token) =>
        Promise.resolve(token === 'token' && active ? principal : null),
    });
    try {
      const disallowedOrigin = post(
        deriveMcpToolName('dispatch-hosted', 'hosted.inventory.list'),
        {}
      );
      disallowedOrigin.headers.set('origin', 'https://untrusted.example');
      const originDenied = await mcp.fetch(disallowedOrigin);
      expect(originDenied.status).toBe(403);
      const missing = await mcp.fetch(new Request(principal.audience));
      expect(missing.status).toBe(401);
      expect(missing.headers.get('www-authenticate')).toContain(
        'resource_metadata='
      );
      const metadata = await mcp.fetch(
        new Request(
          'https://dispatch.example/.well-known/oauth-protected-resource/mcp'
        )
      );
      const metadataBody = await metadata.json();
      expect(metadataBody.resource).toBe(principal.audience);
      expect(mcp.manifest.tools.map((tool) => tool.trailId)).toEqual([
        'hosted.inventory.get',
        'hosted.inventory.list',
      ]);
      const response = await mcp.fetch(
        post(deriveMcpToolName('dispatch-hosted', 'hosted.inventory.list'), {})
      );
      expect(response.headers.get('x-dispatch-contract-sha256')).toBe(
        mcp.contractHash
      );
      expect(JSON.stringify(await parse(response))).toContain('synthetic one');
      const sibling = await parse(
        await mcp.fetch(
          post(deriveMcpToolName('dispatch-hosted', 'hosted.inventory.get'), {
            id: 'two',
          })
        )
      );
      expect(sibling.result.isError).toBe(true);
      expect(JSON.stringify(sibling)).not.toContain('private sibling');
      const forged = await parse(
        await mcp.fetch(
          post(deriveMcpToolName('dispatch-hosted', 'hosted.inventory.get'), {
            actorId: 'b',
            id: 'two',
          })
        )
      );
      expect(forged.result.isError).toBe(true);
      expect(JSON.stringify(forged)).not.toContain('private sibling');
      active = false;
      const revoked = await mcp.fetch(
        post(deriveMcpToolName('dispatch-hosted', 'hosted.inventory.list'), {})
      );
      expect(revoked.status).toBe(401);
    } finally {
      await mcp.close();
    }
  });
  test('routes serialized HTTPS URLs while preserving exact OAuth audience identifiers', async () => {
    for (const audience of [
      'https://DISPATCH.example:443/mcp',
      'https://dispatch.example',
    ]) {
      const grant = { ...principal, audience };
      const mcp = createHostedMcp({
        audience,
        inventory: () => rows,
        issuer: principal.issuer,
        verifyAccessToken: () => Promise.resolve(grant),
      });
      try {
        const refused = await mcp.fetch(new Request(audience));
        expect(refused.status).toBe(401);
        const resource = new URL(audience);
        const suffix = resource.pathname === '/' ? '' : resource.pathname;
        const metadata = await mcp.fetch(
          new Request(
            `https://dispatch.example/.well-known/oauth-protected-resource${suffix}`
          )
        );
        expect(metadata.status).toBe(200);
        const document = await metadata.json();
        expect(document.resource).toBe(audience);
        const list = new Request(audience, {
          body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/list' }),
          headers: {
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer token',
            'content-type': 'application/json',
          },
          method: 'POST',
        });
        const listed = await parse(await mcp.fetch(list));
        expect(listed.result.tools).toHaveLength(2);
      } finally {
        await mcp.close();
      }
    }
  });
});
