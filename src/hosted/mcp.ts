import { createHash } from 'node:crypto';

import { AuthError, Result } from '@ontrails/core';
import { deriveMcpTools } from '@ontrails/mcp';
import { createFetchHandler } from '@ontrails/mcp/fetch';

import { createHostedAuthentication } from './auth.js';
import type { HostedAuthenticationOptions } from './auth.js';
import {
  createHostedInventory,
  hostedInventoryIds,
  hostedPrincipalPermit,
  HOSTED_INVENTORY_SCOPE,
} from './inventory.js';
import type { HostedInventoryReader } from './inventory.js';

export const createHostedMcp = (
  options: HostedAuthenticationOptions & {
    readonly inventory: HostedInventoryReader;
  }
) => {
  const auth = createHostedAuthentication(options);
  const graph = createHostedInventory(options.inventory);
  const definitions = deriveMcpTools(graph, {
    include: hostedInventoryIds,
  })
    .unwrap()
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const manifest = {
    schemaVersion: 1,
    tools: definitions.map(
      ({
        name,
        description,
        inputSchema,
        outputSchema,
        annotations,
        trailId,
      }) => ({
        annotations,
        description,
        inputSchema,
        name,
        outputSchema,
        trailId,
      })
    ),
  };
  const contractHash = createHash('sha256')
    .update(JSON.stringify(manifest))
    .digest('hex');
  const resource = new URL(auth.audience);
  const metadataUrl = new URL(
    `/.well-known/oauth-protected-resource${resource.pathname === '/' ? '' : resource.pathname}`,
    resource.origin
  ).href;
  const handler = createFetchHandler(graph, {
    allowedHosts: [resource.hostname],
    include: hostedInventoryIds,
    mcpResources: false,
    resolvePermit: async ({ authorization }) => {
      const principal = await auth.authenticate(authorization ?? null);
      return principal === null
        ? Result.err(new AuthError('An active hosted grant is required'))
        : Result.ok(hostedPrincipalPermit(principal));
    },
    version: '1',
  });
  return {
    close: handler.close,
    contractHash,
    async fetch(request: Request): Promise<Response> {
      if (request.method === 'GET' && request.url === metadataUrl) {
        return Response.json(
          {
            authorization_servers: [auth.issuer],
            bearer_methods_supported: ['header'],
            resource: auth.audience,
            scopes_supported: [HOSTED_INVENTORY_SCOPE],
          },
          { headers: { 'cache-control': 'no-store' } }
        );
      }
      if (request.url !== resource.href) {
        return new Response(null, { status: 404 });
      }
      const principal = await auth.authenticate(
        request.headers.get('authorization')
      );
      if (principal === null) {
        return Response.json(
          { error: 'unauthorized' },
          {
            headers: {
              'cache-control': 'no-store',
              'www-authenticate': `Bearer resource_metadata="${metadataUrl}"`,
            },
            status: 401,
          }
        );
      }
      if (!principal.scopes.includes(HOSTED_INVENTORY_SCOPE)) {
        return Response.json(
          { error: 'insufficient_scope' },
          {
            headers: {
              'cache-control': 'no-store',
              'www-authenticate': `Bearer error="insufficient_scope", scope="${HOSTED_INVENTORY_SCOPE}"`,
            },
            status: 403,
          }
        );
      }
      const response = await handler.fetch(request);
      const headers = new Headers(response.headers);
      headers.set('cache-control', 'no-store');
      headers.set('x-dispatch-contract-sha256', contractHash);
      return new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      });
    },
    manifest,
  };
};
