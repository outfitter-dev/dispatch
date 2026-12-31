import { timingSafeEqual } from 'node:crypto';

import * as Trails from '@ontrails/core';
import { createFetchHandler } from '@ontrails/mcp/fetch';
import { createTokenCallbackAdapter } from '@ontrails/permits';
import type { AuthAdapter } from '@ontrails/permits';

import * as appModule from '../app.js';
import { operatorHttpMcpAllowlist } from '../mcp-boundary.js';
import { localOperatorPermit } from '../permits.js';
import { identityStoreResource } from '../services/identity.js';
import type { IdentityStore } from '../store/identity/store.js';
import { usageReader, usageReaderResource } from '../usage/reader.js';
import {
  DEFAULT_OPERATOR_MCP_HOST,
  DEFAULT_OPERATOR_MCP_PORT,
  MIN_BEARER_TOKEN_LENGTH,
} from './operator-mcp-defaults.js';

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '*']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export const isLoopbackBindHostname = (hostname: string): boolean => {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized) || normalized.startsWith('127.');
};

export type OperatorMcpHttpOptions = Readonly<{
  allowPlaintextNonLoopback?: boolean;
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  bearerToken: string;
  /** Exact registered host selected by the owning server. */
  hostId?: string;
  hostname?: string;
  identity: IdentityStore;
  usageEnv?: Readonly<Record<string, string | undefined>>;
  instanceId?: string;
  port?: number;
  tls?: Readonly<{ cert: string; key: string }>;
}>;

export interface OperatorMcpHttpServerHandle {
  readonly hostname: string;
  /** Loopback address of `/health`, when the MCP address is not plain loopback. */
  readonly localHealthUrl?: string;
  readonly mcpUrl: string;
  readonly port: number;
  stop(): Promise<void>;
}

const sha256Bytes = async (value: string): Promise<Uint8Array<ArrayBuffer>> => {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return new Uint8Array(digest);
};

const constantTimeEqualBytes = (
  a: Uint8Array<ArrayBuffer>,
  b: Uint8Array<ArrayBuffer>
): boolean => {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: BufferSource, y: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(a, b);
  }
  return timingSafeEqual(a, b);
};

/**
 * Verifies an HTTP `Authorization: Bearer <token>` header against the expected
 * operator token using SHA-256 + constant-time byte comparison so length
 * differences never leak timing information.
 */
export const verifyBearerToken = async (
  authorizationHeader: string | null,
  expectedToken: string
): Promise<boolean> => {
  if (
    authorizationHeader === null ||
    expectedToken.length === 0 ||
    !authorizationHeader.startsWith('Bearer ')
  ) {
    return false;
  }
  const presented = authorizationHeader.slice('Bearer '.length).trim();
  if (presented.length === 0) {
    return false;
  }
  const [presentedDigest, expectedDigest] = await Promise.all([
    sha256Bytes(presented),
    sha256Bytes(expectedToken),
  ]);
  return constantTimeEqualBytes(presentedDigest, expectedDigest);
};

/**
 * The operator HTTP MCP credential check as a Trails auth adapter. It reads
 * the `Authorization: Bearer` header, verifies the token in constant time,
 * and admits the local operator permit, which holds every local scope.
 */
export const createOperatorAuthAdapter = (expectedToken: string): AuthAdapter =>
  createTokenCallbackAdapter({
    extractToken: (input) => input.authorization,
    lookup: async (authorization) =>
      Trails.Result.ok(
        (await verifyBearerToken(authorization, expectedToken))
          ? localOperatorPermit('operator-http-mcp')
          : null
      ),
  });

export const validateBindHostname = (
  hostname: string
): Trails.Result<string, Trails.ValidationError> => {
  const trimmed = hostname.trim();
  if (trimmed.length === 0) {
    return Trails.Result.err(
      new Trails.ValidationError('MCP bind hostname must not be empty')
    );
  }
  if (WILDCARD_HOSTS.has(trimmed)) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Wildcard bind "${trimmed}" is refused; bind to 127.0.0.1 (for rex forward) or an explicit tailnet interface address`
      )
    );
  }
  return Trails.Result.ok(trimmed);
};

const unauthorizedResponse = (): Response =>
  Response.json(
    {
      error: 'unauthorized',
      message: 'Valid Bearer token is required',
    },
    {
      headers: {
        'www-authenticate': 'Bearer realm="dispatch-next"',
      },
      status: 401,
    }
  );

const formatHostForUrl = (hostname: string): string =>
  hostname.includes(':') && !hostname.startsWith('[')
    ? `[${hostname}]`
    : hostname;

const normalizeAllowedHostEntry = (hostname: string): string =>
  hostname.includes(':') && !hostname.startsWith('[')
    ? `[${hostname}]`
    : hostname;

/**
 * Serves `/health` on a loopback port of its own, so server control on this
 * machine does not depend on the certificate of the MCP address.
 */
const startLocalHealthServer = (health: () => Response) => {
  const server = Bun.serve({
    fetch: (request) =>
      request.method === 'GET' && new URL(request.url).pathname === '/health'
        ? health()
        : new Response('Not Found', { status: 404 }),
    hostname: DEFAULT_OPERATOR_MCP_HOST,
    port: 0,
  });
  return {
    stop: () => server.stop(true),
    url: `http://${DEFAULT_OPERATOR_MCP_HOST}:${String(server.port)}/health`,
  };
};

/**
 * Starts the bearer-authenticated Streamable HTTP operator MCP endpoint on
 * loopback by default (`127.0.0.1`) or an explicitly configured non-wildcard
 * tailnet address (`DISPATCH_MCP_BIND`).
 */
export const startOperatorMcpHttpServer = (
  options: OperatorMcpHttpOptions
): Trails.Result<OperatorMcpHttpServerHandle, Trails.TrailsError> => {
  // Presented tokens are trimmed, so a token read with a trailing newline must be too.
  const bearerToken = options.bearerToken.trim();
  if (bearerToken.length < MIN_BEARER_TOKEN_LENGTH) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `DISPATCH_MCP_BEARER_TOKEN must be at least ${MIN_BEARER_TOKEN_LENGTH} characters`
      )
    );
  }
  const validHost = validateBindHostname(
    options.hostname ?? DEFAULT_OPERATOR_MCP_HOST
  );
  if (validHost.isErr()) {
    return validHost;
  }
  const hostname = validHost.value;
  if (
    !isLoopbackBindHostname(hostname) &&
    options.tls === undefined &&
    options.allowPlaintextNonLoopback !== true
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Refusing plaintext bearer HTTP bind on non-loopback host "${hostname}"; bind to 127.0.0.1 (for rex forward / SSH tunnel), supply TLS (DISPATCH_MCP_TLS_CERT + DISPATCH_MCP_TLS_KEY), or explicitly acknowledge an encrypted mesh with allowPlaintextNonLoopback`
      )
    );
  }
  const overlays = Trails.resolveTrailsOverlays(appModule, '../app.js');

  const allowedHostSet = new Set<string>([
    'localhost',
    '127.0.0.1',
    '[::1]',
    normalizeAllowedHostEntry(hostname),
    ...(options.allowedHosts ?? []).map(normalizeAllowedHostEntry),
  ]);

  const operatorAuth = createOperatorAuthAdapter(bearerToken);
  const mcpHandler = createFetchHandler(appModule.app, {
    allowedHosts: [...allowedHostSet],
    allowedOrigins: options.allowedOrigins,
    createContext: () =>
      Trails.createTrailContext({
        env:
          options.hostId === undefined
            ? {}
            : { DISPATCH_HOST_ID: options.hostId },
      }),
    include: operatorHttpMcpAllowlist,
    overlays,
    resolvePermit: async ({ authorization }) => {
      const authenticated = await operatorAuth.authenticate({
        ...(authorization === undefined ? {} : { authorization }),
        requestId: crypto.randomUUID(),
        surface: 'mcp',
      });
      if (authenticated.isErr() || authenticated.value === null) {
        return Trails.Result.err(
          new Trails.AuthError('Invalid or missing operator bearer token')
        );
      }
      return Trails.Result.ok(authenticated.value);
    },
    resources: {
      [identityStoreResource.id]: options.identity,
      [usageReaderResource.id]: usageReader(options.usageEnv ?? {}),
    },
  });

  const healthResponse = (): Response =>
    Response.json({
      ...(options.instanceId === undefined
        ? {}
        : { instanceId: options.instanceId, pid: process.pid }),
      ok: true,
      service: 'dispatch-next',
    });

  const server = Bun.serve({
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/health' && request.method === 'GET') {
        return healthResponse();
      }
      if (url.pathname !== '/mcp') {
        return new Response('Not Found', { status: 404 });
      }
      const authorized = await verifyBearerToken(
        request.headers.get('authorization'),
        bearerToken
      );
      if (!authorized) {
        return unauthorizedResponse();
      }
      return await mcpHandler.fetch(request);
    },
    hostname,
    idleTimeout: 0,
    port: options.port ?? DEFAULT_OPERATOR_MCP_PORT,
    ...(options.tls === undefined ? {} : { tls: options.tls }),
  });

  const boundPort = server.port ?? options.port ?? DEFAULT_OPERATOR_MCP_PORT;
  const scheme = options.tls === undefined ? 'http' : 'https';
  const mcpUrl = `${scheme}://${formatHostForUrl(hostname)}:${boundPort}/mcp`;

  const localHealth =
    options.instanceId !== undefined &&
    (options.tls !== undefined || !isLoopbackBindHostname(hostname))
      ? startLocalHealthServer(healthResponse)
      : undefined;

  return Trails.Result.ok({
    hostname,
    ...(localHealth === undefined ? {} : { localHealthUrl: localHealth.url }),
    mcpUrl,
    port: boundPort,
    stop: async () => {
      await mcpHandler.close();
      await localHealth?.stop();
      await server.stop(true);
    },
  });
};
