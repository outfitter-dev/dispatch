import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Stats } from 'node:fs';

import { Result } from '@ontrails/core';

import {
  CLAUDE_CHANNEL_MAX_REQUEST_BYTES,
  claudeChannelDeliverySchema,
  parseClaudeChannelDelivery,
  parseJson,
  readBoundedText,
} from './claude-channel-protocol.js';
import type {
  ClaudeChannelDeliveryRequest,
  ClaudeChannelMetadata,
} from './claude-channel-protocol.js';

export type ClaudeChannelBridgeErrorCode =
  | 'invalid_configuration'
  | 'socket_conflict'
  | 'socket_unavailable'
  | 'stop_failed';

export class ClaudeChannelBridgeError extends Error {
  readonly code: ClaudeChannelBridgeErrorCode;

  constructor(code: ClaudeChannelBridgeErrorCode) {
    super(`Claude channel bridge ${code.replaceAll('_', ' ')}`);
    this.name = 'ClaudeChannelBridgeError';
    this.code = code;
  }
}

export type ClaudeChannelBridgeOptions = Readonly<{
  authorizeDelivery: (delivery: ClaudeChannelDeliveryRequest) => boolean;
  isReady: () => boolean;
  nativeSessionId: string;
  notify: (content: string, metadata: ClaudeChannelMetadata) => Promise<void>;
  ownerGeneration: number;
  ownerId: string;
  socketPath: string;
}>;

type SocketIdentity = Readonly<{ device: number; inode: number }>;

const systemErrorCode = (error: unknown): string | null => {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return null;
};

const optionalStats = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (systemErrorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
};

const ownedByCurrentUser = (stats: Stats): boolean =>
  typeof process.getuid !== 'function' || stats.uid === process.getuid();

const privateDirectory = (stats: Stats): boolean =>
  stats.isDirectory() &&
  !stats.isSymbolicLink() &&
  ownedByCurrentUser(stats) &&
  stats.mode % 0o1000 === 0o700;

const privateSocket = (stats: Stats): boolean =>
  stats.isSocket() &&
  ownedByCurrentUser(stats) &&
  stats.mode % 0o1000 === 0o600;

const sameSocket = (stats: Stats, identity: SocketIdentity): boolean =>
  stats.isSocket() &&
  stats.dev === identity.device &&
  stats.ino === identity.inode;

const response = (
  body: Readonly<Record<string, unknown>>,
  status: number
): Response =>
  Response.json(body, {
    headers: { 'cache-control': 'no-store' },
    status,
  });

const contentLengthTooLarge = (request: Request): boolean => {
  const header = request.headers.get('content-length');
  if (header === null) {
    return false;
  }
  const length = Number(header);
  return (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > CLAUDE_CHANNEL_MAX_REQUEST_BYTES
  );
};

const ready = (isReady: () => boolean): boolean => {
  try {
    return isReady();
  } catch {
    return false;
  }
};

const authorized = (
  authorizeDelivery: (delivery: ClaudeChannelDeliveryRequest) => boolean,
  delivery: ClaudeChannelDeliveryRequest
): boolean => {
  try {
    return authorizeDelivery(delivery);
  } catch {
    return false;
  }
};

const handler =
  (options: ClaudeChannelBridgeOptions) =>
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === '/v1/health') {
      if (request.method !== 'GET') {
        return response({ error: 'method_not_allowed' }, 405);
      }
      return ready(options.isReady)
        ? response({ status: 'ready' }, 200)
        : response({ status: 'not_ready' }, 503);
    }
    if (url.pathname !== '/v1/deliver') {
      return response({ error: 'not_found' }, 404);
    }
    if (request.method !== 'POST') {
      return response({ error: 'method_not_allowed' }, 405);
    }
    if (contentLengthTooLarge(request)) {
      return response({ outcome: 'rejected', reason: 'invalid_request' }, 413);
    }
    const body = await readBoundedText(
      request.body,
      CLAUDE_CHANNEL_MAX_REQUEST_BYTES
    );
    if (!body.ok) {
      return response({ outcome: 'rejected', reason: 'invalid_request' }, 413);
    }
    const delivery = parseClaudeChannelDelivery(parseJson(body.text));
    if (delivery === null) {
      return response({ outcome: 'rejected', reason: 'invalid_request' }, 400);
    }
    if (!ready(options.isReady)) {
      return response(
        {
          deliveryId: delivery.deliveryId,
          outcome: 'rejected',
          reason: 'not_ready',
        },
        503
      );
    }
    if (
      delivery.ownerId !== options.ownerId ||
      delivery.ownerGeneration !== options.ownerGeneration ||
      delivery.nativeSessionId !== options.nativeSessionId
    ) {
      return response(
        {
          deliveryId: delivery.deliveryId,
          outcome: 'rejected',
          reason: 'stale_owner',
        },
        409
      );
    }
    if (!authorized(options.authorizeDelivery, delivery)) {
      return response(
        {
          deliveryId: delivery.deliveryId,
          outcome: 'rejected',
          reason: 'unauthorized_delivery',
        },
        409
      );
    }

    try {
      await options.notify(delivery.content, {
        deliveryId: delivery.deliveryId,
        nativeSessionId: delivery.nativeSessionId,
        ownerGeneration: delivery.ownerGeneration,
        ownerId: delivery.ownerId,
      });
    } catch {
      return response(
        { deliveryId: delivery.deliveryId, outcome: 'unknown' },
        502
      );
    }
    return response(
      { deliveryId: delivery.deliveryId, outcome: 'accepted_pending' },
      202
    );
  };

export type ClaudeChannelBridge = Readonly<{
  socketPath: string;
  stop: () => Promise<Result<void, ClaudeChannelBridgeError>>;
}>;

const restorePreservedPath = (
  socketPath: string,
  preservedPath: string | null
): boolean => {
  if (preservedPath === null) {
    return true;
  }
  try {
    if (optionalStats(socketPath) !== null) {
      return false;
    }
    renameSync(preservedPath, socketPath);
    return true;
  } catch {
    return false;
  }
};

const preserveForeignPath = (
  socketPath: string,
  identity: SocketIdentity | null
): string | null => {
  const current = optionalStats(socketPath);
  if (
    current === null ||
    (identity !== null && sameSocket(current, identity))
  ) {
    return null;
  }
  const preservedPath = join(
    dirname(socketPath),
    `.${basename(socketPath)}.preserved-${randomUUID()}`
  );
  renameSync(socketPath, preservedPath);
  return preservedPath;
};

const createBridge = (
  socketPath: string,
  identity: SocketIdentity,
  server: Bun.Server<undefined>
): ClaudeChannelBridge => {
  let cleanupFailed = false;
  let stopped = false;
  const stop = async (): Promise<Result<void, ClaudeChannelBridgeError>> => {
    if (stopped) {
      return cleanupFailed
        ? Result.err(new ClaudeChannelBridgeError('stop_failed'))
        : Result.ok();
    }
    let preservedPath: string | null = null;
    try {
      preservedPath = preserveForeignPath(socketPath, identity);
    } catch {
      return Result.err(new ClaudeChannelBridgeError('stop_failed'));
    }
    try {
      await server.stop(true);
    } catch {
      restorePreservedPath(socketPath, preservedPath);
      return Result.err(new ClaudeChannelBridgeError('stop_failed'));
    }
    stopped = true;
    try {
      const current = optionalStats(socketPath);
      if (current !== null && sameSocket(current, identity)) {
        unlinkSync(socketPath);
      }
      if (!restorePreservedPath(socketPath, preservedPath)) {
        cleanupFailed = true;
        return Result.err(new ClaudeChannelBridgeError('stop_failed'));
      }
      return Result.ok();
    } catch {
      cleanupFailed = true;
      return Result.err(new ClaudeChannelBridgeError('stop_failed'));
    }
  };
  return { socketPath, stop };
};

const cleanupFailedStart = async (
  server: Bun.Server<undefined>,
  socketPath: string,
  identity: SocketIdentity | null
): Promise<void> => {
  let preservedPath: string | null = null;
  try {
    preservedPath = preserveForeignPath(socketPath, identity);
    await server.stop(true);
    const current = optionalStats(socketPath);
    if (
      current !== null &&
      identity !== null &&
      sameSocket(current, identity)
    ) {
      unlinkSync(socketPath);
    }
    restorePreservedPath(socketPath, preservedPath);
  } catch {
    restorePreservedPath(socketPath, preservedPath);
  }
};

const validateConfiguration = (options: ClaudeChannelBridgeOptions): boolean =>
  typeof options.authorizeDelivery === 'function' &&
  typeof options.isReady === 'function' &&
  typeof options.notify === 'function' &&
  claudeChannelDeliverySchema.safeParse({
    content: 'configuration-check',
    deliveryId: 'configuration-check',
    nativeSessionId: options.nativeSessionId,
    ownerGeneration: options.ownerGeneration,
    ownerId: options.ownerId,
  }).success;

export const startClaudeChannelBridge = (
  options: ClaudeChannelBridgeOptions
): Result<ClaudeChannelBridge, ClaudeChannelBridgeError> => {
  if (!isAbsolute(options.socketPath) || !validateConfiguration(options)) {
    return Result.err(new ClaudeChannelBridgeError('invalid_configuration'));
  }
  const parent = dirname(options.socketPath);
  try {
    if (optionalStats(parent) === null) {
      mkdirSync(parent, { mode: 0o700, recursive: true });
    }
    const parentStats = lstatSync(parent);
    if (!privateDirectory(parentStats)) {
      return Result.err(new ClaudeChannelBridgeError('invalid_configuration'));
    }
    if (optionalStats(options.socketPath) !== null) {
      return Result.err(new ClaudeChannelBridgeError('socket_conflict'));
    }
  } catch {
    return Result.err(new ClaudeChannelBridgeError('socket_unavailable'));
  }

  let server: Bun.Server<undefined>;
  try {
    server = Bun.serve({
      fetch: handler(options),
      unix: options.socketPath,
    });
  } catch {
    return Result.err(new ClaudeChannelBridgeError('socket_unavailable'));
  }

  let identity: SocketIdentity | null = null;
  try {
    const bound = lstatSync(options.socketPath);
    identity = { device: bound.dev, inode: bound.ino };
    chmodSync(options.socketPath, 0o600);
    const secured = lstatSync(options.socketPath);
    if (!privateSocket(secured) || !sameSocket(secured, identity)) {
      throw new Error('socket security check failed');
    }
  } catch {
    void cleanupFailedStart(server, options.socketPath, identity);
    return Result.err(new ClaudeChannelBridgeError('socket_unavailable'));
  }
  return Result.ok(createBridge(options.socketPath, identity, server));
};
