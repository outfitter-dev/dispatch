import { createHash } from 'node:crypto';

import { AuthError, PermissionError, Result, topo } from '@ontrails/core';
import type { BasePermit } from '@ontrails/core';
import { deriveMcpTools } from '@ontrails/mcp';
import { createFetchHandler } from '@ontrails/mcp/fetch';

import { createHostedAuthentication } from './auth.js';
import { originFingerprint } from './correspondence-origin.js';
import type { CorrespondenceOrigin } from './correspondence-origin.js';
import type { HostedAuthenticationOptions } from './auth.js';
import { createHostedInventory, hostedPrincipalPermit } from './inventory.js';
import type { HostedInventoryReader } from './inventory.js';
import { createQuietLinkTrails } from './quiet-links.js';
import type { QuietLinkService } from './quiet-links.js';
import {
  connectorReceiptSchema,
  createQuietMailboxTrails,
} from './quiet-mailbox.js';
import type { QuietMailboxService } from './quiet-mailbox.js';
import {
  QUIET_CAPABILITY_HEADER,
  QUIET_CAPABILITY_META,
  quietSessionMarker,
} from './quiet-context.js';
import type { QuietInvocation } from './quiet-context.js';

import {
  quietResponseAuthorized,
  quietStreamResponse,
} from './quiet-response.js';
import type { DedicatedSessionResolver } from './quiet-response.js';

interface QuietMcpOptions extends HostedAuthenticationOptions {
  /** Offer only grant-scoped address listing and redacted correspondence. */
  readonly connector?: 'inventory' | 'correspondence';
  readonly inventory: HostedInventoryReader;
  readonly links: QuietLinkService;
  readonly mailbox: QuietMailboxService;
  /** When configured, every caller must have an explicit current exclusive mailbox.
   * Null means unavailable or revoked, never a fallback to a shared grant. */
  readonly resolveDedicatedSession?: DedicatedSessionResolver;
}

const createGraph = (
  options: QuietMcpOptions,
  lookup: (permit: BasePermit | undefined) => Promise<QuietInvocation>
) => {
  if (options.connector) {
    const inventory = createHostedInventory(options.inventory);
    return topo('dispatch-hosted', {
      ...Object.fromEntries(
        [...inventory.trails].filter(([id]) => id === 'hosted.inventory.list')
      ),
      ...(options.connector === 'inventory'
        ? {}
        : createQuietMailboxTrails(
            options.mailbox,
            lookup,
            connectorReceiptSchema
          )),
    });
  }
  return topo('dispatch-hosted', {
    ...(options.resolveDedicatedSession
      ? {}
      : {
          ...Object.fromEntries(
            createHostedInventory(options.inventory).trails
          ),
          ...createQuietLinkTrails(options.links, lookup),
        }),
    ...createQuietMailboxTrails(options.mailbox, lookup),
  });
};

/** Portable public actor boundary. Database-backed services are injected by the runtime. */
export const createQuietMcp = (options: QuietMcpOptions) => {
  const auth = createHostedAuthentication(options);
  let closed = false;
  const calls = new WeakMap<BasePermit, QuietInvocation>();
  const graph = createGraph(options, async (permit) => {
    const call = permit && calls.get(permit);
    if (!call || closed || !(await call.validateGrant()) || closed) {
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
  const scopes = [
    ...new Set(
      graph
        .list()
        .flatMap(({ permit }) =>
          permit && permit !== 'public' ? permit.scopes : []
        )
    ),
  ].toSorted();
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
      if (closed) {
        return new Response(null, { status: 503 });
      }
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
      let capability: string | undefined;
      let capabilityReserved = false;
      let initialOrigin: CorrespondenceOrigin | undefined;
      const sessionChecks: (() => unknown)[] = [];
      const handler = createFetchHandler(graph, {
        allowedHosts: [resource.hostname],
        mcpResources: false,
        oauth: { issuer: auth.issuer, resource: auth.audience },
        resolvePermit: async ({ authorization, _meta }) => {
          const current = await auth.authenticate(authorization ?? null);
          if (!current) {
            return Result.err(
              new AuthError('An active hosted grant is required')
            );
          }
          let dedicated: CorrespondenceOrigin | null;
          try {
            dedicated =
              (await options.resolveDedicatedSession?.(current)) ?? null;
          } catch {
            return Result.err(
              new PermissionError('Current mailbox grant is unavailable')
            );
          }
          if (options.resolveDedicatedSession) {
            if (
              !dedicated ||
              (initialOrigin &&
                originFingerprint(initialOrigin) !==
                  originFingerprint(dedicated))
            ) {
              return Result.err(
                new PermissionError(
                  'An active exclusive mailbox grant is required'
                )
              );
            }
            initialOrigin = { ...dedicated };
          }
          const permit = hostedPrincipalPermit(current);
          const marker =
            quietSessionMarker(_meta) ?? (dedicated ? 'dedicated-mailbox' : '');
          const credential = _meta?.[QUIET_CAPABILITY_META];
          if (dedicated && credential !== undefined) {
            return Result.err(
              new PermissionError(
                'Exclusive mailbox credentials cannot be combined'
              )
            );
          }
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
            checkBeforeRelease: (check) => sessionChecks.push(check),
            dedicatedConversationId: dedicated?.conversationId ?? null,
            principal: current,
            requireSession() {
              if (typeof credential === 'string' && credential) {
                const check = () =>
                  options.links.authorize(current, marker, credential);
                check();
                sessionChecks.push(check);
              }
            },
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
              sessionChecks.push(() =>
                options.links.authorize(current, marker, value)
              );
            },
            validateGrant: () =>
              quietResponseAuthorized(
                auth.authenticate,
                authorization ?? null,
                current,
                options.resolveDedicatedSession,
                initialOrigin,
                []
              ),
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
          if (closed) {
            return new Response(null, { status: 503 });
          }
          await handler.close();
          active.delete(handler);
          if (
            !(await quietResponseAuthorized(
              auth.authenticate,
              request.headers.get('authorization'),
              principal,
              options.resolveDedicatedSession,
              initialOrigin,
              sessionChecks
            ))
          ) {
            return new Response(null, {
              headers: { 'cache-control': 'no-store' },
              status: 401,
            });
          }
          if (closed) {
            return new Response(null, { status: 503 });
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
        return quietStreamResponse(response, headers, async () => {
          active.delete(handler);
          await handler.close();
        });
      } catch (error) {
        active.delete(handler);
        await handler.close();
        throw error;
      }
    },
    manifest,
  };
};
