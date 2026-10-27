import { lstatSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { Stats } from 'node:fs';

import { Result } from '@ontrails/core';

import {
  CLAUDE_CHANNEL_MAX_REQUEST_BYTES,
  CLAUDE_CHANNEL_MAX_RESPONSE_BYTES,
  claudeChannelDeliverySchema,
  parseClaudeChannelResponse,
  parseJson,
  readBoundedText,
} from './claude-channel-protocol.js';
import type {
  ClaudeChannelAccepted,
  ClaudeChannelDeliveryRequest,
} from './claude-channel-protocol.js';

export type ClaudeChannelSubmissionErrorKind =
  | 'rejected'
  | 'unavailable'
  | 'unknown';

export class ClaudeChannelSubmissionError extends Error {
  readonly kind: ClaudeChannelSubmissionErrorKind;
  readonly reason:
    | 'invalid_request'
    | 'not_ready'
    | 'stale_owner'
    | 'unauthorized_delivery'
    | 'transport';

  constructor(
    kind: ClaudeChannelSubmissionErrorKind,
    reason:
      | 'invalid_request'
      | 'not_ready'
      | 'stale_owner'
      | 'unauthorized_delivery'
      | 'transport' = 'transport'
  ) {
    super(`Claude channel submission ${kind}`);
    this.name = 'ClaudeChannelSubmissionError';
    this.kind = kind;
    this.reason = reason;
  }
}

export type ClaudeChannelSubmitInput = ClaudeChannelDeliveryRequest &
  Readonly<{ socketPath: string }>;

type UnixRequestInit = RequestInit & Readonly<{ unix: string }>;

export type ClaudeChannelClientRunner = (
  url: string,
  init: UnixRequestInit
) => Promise<Response>;

export type ClaudeChannelClientOptions = Readonly<{
  deadlineMs?: number;
  runner?: ClaudeChannelClientRunner;
}>;

const errorCode = (error: unknown, depth = 0): string | null => {
  if (depth > 4 || typeof error !== 'object' || error === null) {
    return null;
  }
  if ('code' in error && typeof error.code === 'string') {
    return error.code;
  }
  if ('cause' in error) {
    const causeCode = errorCode(error.cause, depth + 1);
    if (causeCode !== null) {
      return causeCode;
    }
  }
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const nestedCode = errorCode(nested, depth + 1);
      if (nestedCode !== null) {
        return nestedCode;
      }
    }
  }
  return null;
};

const optionalStats = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
};

const privateSocket = (stats: Stats): boolean =>
  stats.isSocket() &&
  stats.mode % 0o1000 === 0o600 &&
  (typeof process.getuid !== 'function' || stats.uid === process.getuid());

const privateDirectory = (stats: Stats): boolean =>
  stats.isDirectory() &&
  !stats.isSymbolicLink() &&
  stats.mode % 0o1000 === 0o700 &&
  (typeof process.getuid !== 'function' || stats.uid === process.getuid());

const defaultRunner: ClaudeChannelClientRunner = (url, init) =>
  fetch(url, init);

const isExpectedRejectionStatus = (
  reason:
    | 'invalid_request'
    | 'not_ready'
    | 'stale_owner'
    | 'unauthorized_delivery',
  status: number
): boolean => {
  if (reason === 'not_ready') {
    return status === 503;
  }
  if (reason === 'stale_owner' || reason === 'unauthorized_delivery') {
    return status === 409;
  }
  return status === 400 || status === 413;
};

const interpretResponse = async (
  response: Response,
  deliveryId: string
): Promise<Result<ClaudeChannelAccepted, ClaudeChannelSubmissionError>> => {
  const body = await readBoundedText(
    response.body,
    CLAUDE_CHANNEL_MAX_RESPONSE_BYTES
  );
  if (!body.ok) {
    return Result.err(new ClaudeChannelSubmissionError('unknown'));
  }
  const parsed = parseClaudeChannelResponse(parseJson(body.text));
  if (parsed === null) {
    return Result.err(new ClaudeChannelSubmissionError('unknown'));
  }
  if (parsed.outcome === 'accepted_pending') {
    return response.status === 202 && parsed.deliveryId === deliveryId
      ? Result.ok(parsed)
      : Result.err(new ClaudeChannelSubmissionError('unknown'));
  }
  if (parsed.outcome === 'unknown') {
    return Result.err(new ClaudeChannelSubmissionError('unknown'));
  }
  if (parsed.deliveryId !== undefined && parsed.deliveryId !== deliveryId) {
    return Result.err(new ClaudeChannelSubmissionError('unknown'));
  }
  if (!isExpectedRejectionStatus(parsed.reason, response.status)) {
    return Result.err(new ClaudeChannelSubmissionError('unknown'));
  }
  return Result.err(
    new ClaudeChannelSubmissionError('rejected', parsed.reason)
  );
};

const runWithDeadline = async <TValue>(
  operation: (signal: AbortSignal) => Promise<TValue>,
  deadlineMs: number
): Promise<TValue> => {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<TValue>();
  const timer = setTimeout(() => {
    controller.abort();
    deadline.reject(new Error('Claude channel deadline expired'));
  }, deadlineMs);
  try {
    return await Promise.race([operation(controller.signal), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
};

export const submitClaudeChannel = async (
  input: ClaudeChannelSubmitInput,
  options: ClaudeChannelClientOptions = {}
): Promise<Result<ClaudeChannelAccepted, ClaudeChannelSubmissionError>> => {
  const { socketPath, ...delivery } = input;
  const validated = claudeChannelDeliverySchema.safeParse(delivery);
  if (!validated.success) {
    return Result.err(
      new ClaudeChannelSubmissionError('rejected', 'invalid_request')
    );
  }
  const deadlineMs = options.deadlineMs ?? 3000;
  if (
    !isAbsolute(socketPath) ||
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs <= 0 ||
    deadlineMs > 30_000
  ) {
    return Result.err(
      new ClaudeChannelSubmissionError('rejected', 'invalid_request')
    );
  }
  const body = JSON.stringify(validated.data);
  if (
    new TextEncoder().encode(body).byteLength > CLAUDE_CHANNEL_MAX_REQUEST_BYTES
  ) {
    return Result.err(
      new ClaudeChannelSubmissionError('rejected', 'invalid_request')
    );
  }
  try {
    const parent = optionalStats(dirname(socketPath));
    const stats = optionalStats(socketPath);
    if (
      parent === null ||
      !privateDirectory(parent) ||
      stats === null ||
      !privateSocket(stats)
    ) {
      return Result.err(new ClaudeChannelSubmissionError('unavailable'));
    }
  } catch {
    return Result.err(new ClaudeChannelSubmissionError('unavailable'));
  }

  const runner = options.runner ?? defaultRunner;
  try {
    return await runWithDeadline(async (signal) => {
      const response = await runner('http://localhost/v1/deliver', {
        body,
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        signal,
        unix: socketPath,
      });
      return interpretResponse(response, validated.data.deliveryId);
    }, deadlineMs);
  } catch (error) {
    const code = errorCode(error);
    if (
      code === 'ECONNREFUSED' ||
      code === 'ENOENT' ||
      code === 'FailedToOpenSocket'
    ) {
      return Result.err(new ClaudeChannelSubmissionError('unavailable'));
    }
    return Result.err(new ClaudeChannelSubmissionError('unknown'));
  }
};
