import { createHash } from 'node:crypto';

import { AuthError, Result, topo } from '@ontrails/core';
import type { BasePermit } from '@ontrails/core';
import { deriveMcpTools } from '@ontrails/mcp';
import { createFetchHandler } from '@ontrails/mcp/fetch';

import { createHostedAuthentication } from './auth.js';
import type { HostedAuthenticationOptions, HostedPrincipal } from './auth.js';
import {
  createHostedInventory,
  hostedPrincipalPermit,
  HOSTED_INVENTORY_SCOPE,
} from './inventory.js';
import type { HostedInventoryReader } from './inventory.js';
import { createQuietLinkTrails } from './quiet-links.js';
import type { QuietLinkService } from './quiet-links.js';
import { createQuietMailboxTrails } from './quiet-mailbox.js';
import type { QuietMailboxService } from './quiet-mailbox.js';
import {
  QUIET_CAPABILITY_HEADER,
  QUIET_CAPABILITY_META,
  QUIET_LINK_SCOPE,
  quietScopes,
  quietSessionMarker,
} from './quiet-context.js';
import type { QuietInvocation } from './quiet-context.js';

interface QuietMcpOptions extends HostedAuthenticationOptions {
  readonly inventory: HostedInventoryReader;
  readonly links: QuietLinkService;
  readonly mailbox: QuietMailboxService;
  /** Must verify the current grant is explicitly exclusive to exactly this enrolled mailbox. */
  readonly resolveDedicatedSession?: (
    principal: HostedPrincipal
  ) => Promise<{ conversationId: string } | null>;
}

const createGraph = (
  options: QuietMcpOptions,
  lookup: (permit: BasePermit | undefined) => QuietInvocation
) =>
  topo('dispatch-hosted', {
    ...Object.fromEntries(createHostedInventory(options.inventory).trails),
    ...createQuietLinkTrails(options.links, lookup),
    ...createQuietMailboxTrails(options.mailbox, lookup),
  });

/** Portable public actor boundary. Database-backed services are injected by the runtime. */
export const createQuietMcp = (options: QuietMcpOptions) => {
  const auth = createHostedAuthentication(options);
  const calls = new WeakMap<BasePermit, QuietInvocation>();
  const graph = createGraph(options, (permit) => {
    const call = permit && calls.get(permit);
    if (!call) {
      throw new AuthError('An authenticated request context is required');
    }
    return call;
  });
  const definitions = deriveMcpTools(graph)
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
  const metadataUrls = new Set([
    new URL('/.well-known/oauth-protected-resource', resource.origin).href,
    new URL(
      `/.well-known/oauth-protected-resource${resource.pathname === '/' ? '' : resource.pathname}`,
      resource.origin
    ).href,
  ]);
  const active = new Set<ReturnType<typeof createFetchHandler>>();
  const scopes = [HOSTED_INVENTORY_SCOPE, ...quietScopes];
  let closed = false;
  return {
    async close() {
      closed = true;
      await Promise.all([...active].map((handler) => handler.close()));
      active.clear();
    },
    contractHash,
    async fetch(request: Request): Promise<Response> {
      if (closed) {
        return new Response(null, { status: 503 });
      }
      const url = new URL(request.url).href;
      if (request.method === 'GET' && metadataUrls.has(url)) {
        return Response.json(
          {
            authorization_servers: [auth.issuer],
            bearer_methods_supported: ['header'],
            resource: auth.audience,
            scopes_supported: scopes,
          },
          { headers: { 'cache-control': 'no-store' } }
        );
      }
      if (url !== resource.href) {
        return new Response(null, { status: 404 });
      }
      const principal = await auth.authenticate(
        request.headers.get('authorization')
      );
      if (!principal) {
        return Response.json(
          { error: 'unauthorized' },
          {
            headers: {
              'cache-control': 'no-store',
              'www-authenticate': `Bearer resource_metadata="${[...metadataUrls][0]}"`,
            },
            status: 401,
          }
        );
      }
      if (!principal.scopes.some((scope) => scopes.includes(scope))) {
        return new Response(null, {
          headers: { 'cache-control': 'no-store' },
          status: 403,
        });
      }
      let capability: string | undefined;
      let capabilityReserved = false;
      const handler = createFetchHandler(graph, {
        allowedHosts: [resource.hostname],
        mcpResources: false,
        resolvePermit: async ({ authorization, _meta }) => {
          const current = await auth.authenticate(authorization ?? null);
          if (!current) {
            return Result.err(
              new AuthError('An active hosted grant is required')
            );
          }
          let dedicated: { conversationId: string } | null;
          try {
            dedicated =
              (await options.resolveDedicatedSession?.(current)) ?? null;
          } catch {
            return Result.err(
              new AuthError('Current mailbox grant is unavailable')
            );
          }
          // An exclusive mailbox grant has no directory or route-enrollment authority.
          const permit = hostedPrincipalPermit(
            dedicated
              ? {
                  ...current,
                  scopes: current.scopes.filter(
                    (scope) =>
                      ![HOSTED_INVENTORY_SCOPE, QUIET_LINK_SCOPE].includes(
                        scope
                      )
                  ),
                }
              : current
          );
          const marker =
            quietSessionMarker(_meta) ?? (dedicated ? 'dedicated-mailbox' : '');
          const credential = _meta?.[QUIET_CAPABILITY_META];
          calls.set(permit, {
            caller: {
              actorId: current.actorId,
              grantId: current.grantId,
              sessionMarker: marker,
              tenantId: current.tenantId,
            },
            capability:
              typeof credential === 'string' && credential.length <= 1024
                ? credential
                : '',
            dedicatedConversationId: dedicated?.conversationId ?? null,
            principal: current,
            reserveCapability() {
              if (capabilityReserved) {
                throw new AuthError(
                  'Only one credential may be issued per request'
                );
              }
              capabilityReserved = true;
            },
            setCapability(value) {
              capability = value;
            },
          });
          return Result.ok(permit);
        },
        version: '1',
      });
      active.add(handler);
      try {
        const response = await handler.fetch(request);
        const headers = new Headers(response.headers);
        headers.set('cache-control', 'no-store');
        headers.set('x-dispatch-contract-sha256', contractHash);
        if (request.method === 'POST') {
          // Narrow tools have bounded results. Finish dispatch before returning the
          // credential header, because the SDK starts an SSE response before execution.
          const body = await response.arrayBuffer();
          await handler.close();
          active.delete(handler);
          const finalPrincipal = await auth.authenticate(
            request.headers.get('authorization')
          );
          if (
            !finalPrincipal ||
            finalPrincipal.tenantId !== principal.tenantId ||
            finalPrincipal.grantId !== principal.grantId ||
            finalPrincipal.actorId !== principal.actorId ||
            principal.scopes.some(
              (scope) => !finalPrincipal.scopes.includes(scope)
            )
          ) {
            return new Response(null, {
              headers: { 'cache-control': 'no-store' },
              status: 401,
            });
          }
          if (capability) {
            headers.set(QUIET_CAPABILITY_HEADER, capability);
          }
          return new Response(body.byteLength ? body : null, {
            headers,
            status: response.status,
            statusText: response.statusText,
          });
        }
        if (!response.body) {
          await handler.close();
          active.delete(handler);
          return new Response(null, {
            headers,
            status: response.status,
            statusText: response.statusText,
          });
        }
        const reader = response.body.getReader();
        const finish = async () => {
          active.delete(handler);
          await handler.close();
        };
        return new Response(
          new ReadableStream({
            async cancel(reason) {
              await reader.cancel(reason);
              await finish();
            },
            async pull(controller) {
              try {
                const next = await reader.read();
                if (next.done) {
                  controller.close();
                  await finish();
                } else {
                  controller.enqueue(next.value);
                }
              } catch (error) {
                controller.error(error);
                await finish();
              }
            },
          }),
          { headers, status: response.status, statusText: response.statusText }
        );
      } catch (error) {
        active.delete(handler);
        await handler.close();
        throw error;
      }
    },
    manifest,
  };
};
