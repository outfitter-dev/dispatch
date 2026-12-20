import { setTimeout as delay } from 'node:timers/promises';

import * as Trails from '@ontrails/core';
import { deriveMcpToolName } from '@ontrails/core';
import { connectStdio, createServer } from '@ontrails/mcp';

import * as appModule from '../app.js';
import { readDispatchConfig } from '../cli/config.js';
import type { DispatchLifecycleEvent } from '../daemon/worker-daemon.js';
import { isLoopbackBindHostname } from '../http/operator-mcp.js';
import { formatLifecycleChannelNotification } from './lifecycle-channel.js';
import type { ClaudeLifecycleChannelNotification } from './lifecycle-channel.js';
import { localOperatorPermit } from '../permits.js';

export const REMOTE_EVENT_WAIT_TOOL_NAME = deriveMcpToolName(
  'dispatch-next',
  'event.wait'
);

export const REMOTE_CLAUDE_LIFECYCLE_CHANNEL_INSTRUCTIONS =
  'Opt-in remote Dispatch Next lifecycle channel for interactive Claude Code sessions enabled with --dangerously-load-development-channels. Streams worker lifecycle transitions from a bearer-authenticated Streamable HTTP Dispatch MCP server and emits notifications/claude/channel wakes.';

export const REMOTE_CLAUDE_LIFECYCLE_CHANNEL_OBSERVE_ONLY_INSTRUCTIONS =
  'Opt-in observe-only remote Dispatch Next lifecycle channel for interactive Claude Code sessions enabled with --dangerously-load-development-channels. Emits read-only notifications/claude/channel wakes for remote Dispatch worker transitions without mutating worker state.';

const DEFAULT_WAIT_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_INITIAL_BACKOFF_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 5000;
const MAX_SEEN_EVENT_IDS = 1000;

type RemoteChannelMcpServer = ReturnType<typeof createServer>;

export interface ParsedClaudeChannelArgs {
  readonly allowPlaintextRemote: boolean;
  readonly forceLocal: boolean;
  readonly lifecycle: boolean;
  readonly observeOnly: boolean;
  readonly remoteUrl?: string;
  readonly token?: string;
}

export type ResolvedClaudeChannelMode =
  | Readonly<{ mode: 'actor' }>
  | Readonly<{ mode: 'local_lifecycle'; observeOnly: boolean }>
  | Readonly<{
      allowPlaintextRemote: boolean;
      bearerToken: string;
      mode: 'remote_lifecycle';
      observeOnly: boolean;
      remoteUrl: string;
    }>;

export type RemoteClaudeLifecycleChannelOptions = Readonly<{
  allowPlaintextRemote?: boolean;
  bearerToken: string;
  connect?: (
    factory: () => RemoteChannelMcpServer
  ) => Promise<{ close: () => Promise<void> }>;
  fetchFn?: typeof fetch;
  initialBackoffMs?: number;
  initialCursor?: string;
  maxBackoffMs?: number;
  notify?: (
    server: RemoteChannelMcpServer,
    payload: ClaudeLifecycleChannelNotification
  ) => Promise<void>;
  observeOnly?: boolean;
  onError?: (error: Error) => void;
  onReconnect?: (attempt: number) => void;
  pollIntervalMs?: number;
  remoteUrl: string;
  waitTimeoutMs?: number;
}>;

export interface RemoteClaudeLifecycleChannel {
  readonly cursor: string | null;
  readonly observeOnly: boolean;
  readonly remoteUrl: string;
  connect(): Promise<Trails.Result<void, Trails.TrailsError>>;
  stop(): Promise<void>;
}

class RemoteAuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'RemoteAuthError';
    this.status = status;
  }
}

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

const readInlineFlagValue = (arg: string, prefix: string): string | undefined =>
  arg.startsWith(prefix) ? arg.slice(prefix.length) : undefined;

const parseValueFlag = (
  argv: readonly string[],
  index: number,
  flag: string
): { nextIndex: number; value: string } | { error: string } => {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('-')) {
    return { error: `Missing value for option "${flag}".` };
  }
  return { nextIndex: index + 1, value: next };
};

export const parseClaudeChannelArgs = (
  argv: readonly string[]
): ParsedClaudeChannelArgs | { error: string } | { help: true } => {
  let allowPlaintextRemote = false;
  let forceLocal = false;
  let lifecycle = false;
  let observeOnly = false;
  let remoteUrl: string | undefined;
  let token: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      return { help: true };
    }
    if (arg === '--allow-plaintext-remote') {
      allowPlaintextRemote = true;
      continue;
    }
    if (arg === '--lifecycle') {
      lifecycle = true;
      continue;
    }
    if (arg === '--observe-only') {
      observeOnly = true;
      continue;
    }
    if (arg === '--local') {
      forceLocal = true;
      continue;
    }
    const inlineRemote = readInlineFlagValue(arg, '--remote=');
    if (inlineRemote !== undefined) {
      if (inlineRemote.trim().length === 0) {
        return { error: 'Missing value for option "--remote".' };
      }
      remoteUrl = inlineRemote.trim();
      continue;
    }
    if (arg === '--remote') {
      const parsed = parseValueFlag(argv, i, '--remote');
      if ('error' in parsed) {
        return parsed;
      }
      remoteUrl = parsed.value.trim();
      i = parsed.nextIndex;
      continue;
    }
    const inlineToken = readInlineFlagValue(arg, '--token=');
    if (inlineToken !== undefined) {
      if (inlineToken.trim().length === 0) {
        return { error: 'Missing value for option "--token".' };
      }
      token = inlineToken.trim();
      continue;
    }
    if (arg === '--token') {
      const parsed = parseValueFlag(argv, i, '--token');
      if ('error' in parsed) {
        return parsed;
      }
      token = parsed.value.trim();
      i = parsed.nextIndex;
      continue;
    }
    return { error: `Unknown option "${arg}" for \`dispatch channel\`.` };
  }

  return {
    allowPlaintextRemote,
    forceLocal,
    lifecycle,
    observeOnly,
    ...(remoteUrl === undefined ? {} : { remoteUrl }),
    ...(token === undefined ? {} : { token }),
  };
};

const remoteEndpointsMatch = (left: string, right: string): boolean => {
  try {
    const parsedLeft = new URL(left);
    const parsedRight = new URL(right);
    return (
      parsedLeft.origin === parsedRight.origin &&
      parsedLeft.pathname === parsedRight.pathname
    );
  } catch {
    return false;
  }
};

const isPlaintextRemoteAllowed = (
  flag: boolean,
  env: NodeJS.ProcessEnv
): boolean =>
  flag ||
  env.DISPATCH_ALLOW_PLAINTEXT_REMOTE === '1' ||
  env.DISPATCH_ALLOW_PLAINTEXT_REMOTE === 'true';

export const validateRemoteHttpUrl = (
  rawUrl: string,
  allowPlaintextRemote = false
): Trails.Result<string, Trails.ValidationError> => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Remote MCP URL must use http or https protocol: "${rawUrl}"`
        )
      );
    }
    if (
      parsed.protocol === 'http:' &&
      !isLoopbackBindHostname(parsed.hostname) &&
      !allowPlaintextRemote
    ) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Refusing plaintext HTTP remote MCP URL "${rawUrl}" for non-loopback host "${parsed.hostname}"; use https://, tunnel to loopback (127.0.0.1 / localhost), or opt in explicitly with --allow-plaintext-remote or DISPATCH_ALLOW_PLAINTEXT_REMOTE=1`
        )
      );
    }
    return Trails.Result.ok(parsed.toString());
  } catch {
    return Trails.Result.err(
      new Trails.ValidationError(`Invalid remote MCP URL: "${rawUrl}"`)
    );
  }
};

export const resolveClaudeChannelMode = (
  parsed: ParsedClaudeChannelArgs,
  env: NodeJS.ProcessEnv = process.env
): Trails.Result<ResolvedClaudeChannelMode, Trails.TrailsError> => {
  if (!parsed.lifecycle && parsed.remoteUrl === undefined) {
    return Trails.Result.ok({ mode: 'actor' });
  }
  const configResult = readDispatchConfig(env);
  const config = configResult.isOk() ? configResult.value : {};

  const remoteUrl =
    nonEmpty(parsed.remoteUrl) ??
    (parsed.forceLocal ? undefined : nonEmpty(env.DISPATCH_REMOTE_URL)) ??
    (parsed.forceLocal ? undefined : nonEmpty(config.remoteUrl));

  if (remoteUrl === undefined) {
    return Trails.Result.ok({
      mode: 'local_lifecycle',
      observeOnly: parsed.observeOnly,
    });
  }

  const allowPlaintextRemote = isPlaintextRemoteAllowed(
    parsed.allowPlaintextRemote,
    env
  );
  const validUrl = validateRemoteHttpUrl(remoteUrl, allowPlaintextRemote);
  if (validUrl.isErr()) {
    return validUrl;
  }

  const explicitToken =
    nonEmpty(parsed.token) ?? nonEmpty(env.DISPATCH_REMOTE_TOKEN);
  const savedRemoteUrl = nonEmpty(config.remoteUrl);
  const savedRemoteToken = nonEmpty(config.remoteToken);
  const matchesSavedEndpoint =
    savedRemoteUrl !== undefined &&
    remoteEndpointsMatch(validUrl.value, savedRemoteUrl);

  const bearerToken =
    explicitToken ?? (matchesSavedEndpoint ? savedRemoteToken : undefined);

  if (bearerToken === undefined) {
    if (savedRemoteToken !== undefined && !matchesSavedEndpoint) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Refusing to send saved remoteToken to "${validUrl.value}" because it belongs to configured remoteUrl "${savedRemoteUrl ?? 'unset'}"; supply --token or DISPATCH_REMOTE_TOKEN for this endpoint`
        )
      );
    }
    return Trails.Result.err(
      new Trails.ValidationError(
        'Remote Claude channel requires a bearer token via --token, DISPATCH_REMOTE_TOKEN, or remoteToken in ~/.config/dispatch/config.json'
      )
    );
  }

  return Trails.Result.ok({
    allowPlaintextRemote,
    bearerToken,
    mode: 'remote_lifecycle',
    observeOnly: parsed.observeOnly,
    remoteUrl: validUrl.value,
  });
};

const parseMcpHttpBody = async (
  response: Response
): Promise<Record<string, unknown>> => {
  if (response.status === 202 || response.status === 204) {
    return {};
  }
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (text.trim().length === 0) {
    return {};
  }
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((line) => line.length > 0);
    const last = dataLines.at(-1);
    if (last === undefined) {
      throw new Error('Empty SSE stream from remote MCP server');
    }
    return JSON.parse(last) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
};

const extractToolPayload = (
  body: Record<string, unknown>
): { events: DispatchLifecycleEvent[]; nextEventId?: string } => {
  if (body.error !== undefined && body.error !== null) {
    const errObj = body.error as { message?: string };
    throw new Error(errObj.message ?? 'Remote MCP JSON-RPC error');
  }
  const result = body.result as
    | {
        content?: readonly { text?: string; type?: string }[];
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      }
    | undefined;
  if (result === undefined) {
    throw new Error('Missing result in remote MCP tools/call response');
  }
  if (result.isError === true) {
    const text = result.content?.[0]?.text ?? 'Remote event.wait tool error';
    throw new Error(text);
  }
  let payload: Record<string, unknown> | undefined = result.structuredContent;
  if (payload === undefined) {
    const textBlock = result.content?.find(
      (item) => item.type === 'text' && typeof item.text === 'string'
    );
    if (textBlock?.text !== undefined) {
      payload = JSON.parse(textBlock.text) as Record<string, unknown>;
    }
  }
  if (payload === undefined) {
    return { events: [] };
  }
  const events = Array.isArray(payload.events)
    ? (payload.events as DispatchLifecycleEvent[])
    : [];
  const nextEventId =
    typeof payload.nextEventId === 'string' && payload.nextEventId.length > 0
      ? payload.nextEventId
      : undefined;
  return { events, nextEventId };
};

const sleepWithAbort = async (
  ms: number,
  signal: AbortSignal
): Promise<void> => {
  if (signal.aborted || ms <= 0) {
    return;
  }
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // Aborted while waiting for reconnect backoff.
  }
};

const defaultNotify = async (
  server: RemoteChannelMcpServer,
  payload: ClaudeLifecycleChannelNotification
): Promise<void> => {
  await server.notification({
    method: payload.method,
    params: payload.params,
  });
};

/**
 * Remote Claude Code stdio lifecycle channel (`notifications/claude/channel`)
 * that connects to a bearer-authenticated Streamable HTTP Dispatch MCP server,
 * streams `dispatch-next_event_wait` with continuous cursor tracking and
 * bounded exponential backoff reconnects, and pushes local Claude channel wakes.
 */
export const createRemoteClaudeLifecycleChannel = (
  options: RemoteClaudeLifecycleChannelOptions
): Trails.Result<RemoteClaudeLifecycleChannel, Trails.TrailsError> => {
  const validUrl = validateRemoteHttpUrl(
    options.remoteUrl,
    options.allowPlaintextRemote === true
  );
  if (validUrl.isErr()) {
    return validUrl;
  }
  const bearerToken = options.bearerToken.trim();
  if (bearerToken.length === 0) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Remote channel bearer token must not be empty'
      )
    );
  }

  const remoteUrl = validUrl.value;
  const observeOnly = options.observeOnly === true;
  const fetchFn = options.fetchFn ?? fetch;
  const notify = options.notify ?? defaultNotify;
  const connectFn =
    options.connect ??
    (async (factory: () => RemoteChannelMcpServer) =>
      await connectStdio(factory));
  const waitTimeoutMs = Math.max(
    10,
    Math.min(300_000, options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
  );
  const pollIntervalMs = Math.max(
    10,
    Math.min(5000, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
  );
  const initialBackoffMs = Math.max(
    10,
    options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS
  );
  const maxBackoffMs = Math.max(
    initialBackoffMs,
    options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
  );

  let server: RemoteChannelMcpServer | null = null;
  let connection: { close: () => Promise<void> } | null = null;
  let currentCursor: string | null = options.initialCursor ?? null;
  let sessionId: string | null = null;
  let requestCounter = 0;
  let stopped = false;
  let abortController = new AbortController();
  let loopPromise: Promise<void> | null = null;
  const seenEventIds = new Set<string>();

  const nextId = (): number => {
    requestCounter += 1;
    return requestCounter;
  };

  const rememberEventId = (eventId: string): boolean => {
    if (seenEventIds.has(eventId)) {
      return false;
    }
    seenEventIds.add(eventId);
    if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) {
        seenEventIds.delete(oldest);
      }
    }
    return true;
  };

  const postJsonRpc = async (
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{
    body: Record<string, unknown>;
    sessionId: string | null;
    status: number;
  }> => {
    const headers: Record<string, string> = {
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${bearerToken}`,
      'content-type': 'application/json',
    };
    if (sessionId !== null) {
      headers['mcp-session-id'] = sessionId;
    }
    const response = await fetchFn(remoteUrl, {
      body: JSON.stringify(payload),
      headers,
      method: 'POST',
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new RemoteAuthError(
        response.status,
        `Remote MCP authentication failed with HTTP ${response.status}`
      );
    }
    if (!response.ok) {
      if (response.status === 400 || response.status === 404) {
        sessionId = null;
      }
      throw new Error(`Remote MCP request failed with HTTP ${response.status}`);
    }
    const nextSessionId = response.headers.get('mcp-session-id');
    if (nextSessionId !== null && nextSessionId.length > 0) {
      sessionId = nextSessionId;
    }
    const body = await parseMcpHttpBody(response);
    return { body, sessionId, status: response.status };
  };

  const initializeSession = async (signal: AbortSignal): Promise<void> => {
    sessionId = null;
    const initResponse = await postJsonRpc(
      {
        id: nextId(),
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: {
            name: 'dispatch-remote-claude-channel',
            version: '0.1.0',
          },
          protocolVersion: '2025-03-26',
        },
      },
      signal
    );
    if (initResponse.body.error !== undefined) {
      throw new Error('Remote MCP initialize rejected');
    }
    await postJsonRpc(
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      },
      signal
    );
  };

  const emitEvents = async (
    events: readonly DispatchLifecycleEvent[]
  ): Promise<void> => {
    if (server === null) {
      return;
    }
    for (const event of events) {
      if (!rememberEventId(event.eventId)) {
        continue;
      }
      const payload = formatLifecycleChannelNotification(event);
      try {
        await notify(server, payload);
      } catch {
        // Fail-open channel wake so remote polling continues cleanly.
      }
    }
  };

  const pollOnce = async (
    signal: AbortSignal,
    timeoutOverrideMs?: number
  ): Promise<void> => {
    if (sessionId === null) {
      await initializeSession(signal);
    }
    const response = await postJsonRpc(
      {
        id: nextId(),
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: {
            ...(currentCursor === null ? {} : { afterEventId: currentCursor }),
            pollIntervalMs,
            timeoutMs: timeoutOverrideMs ?? waitTimeoutMs,
          },
          name: REMOTE_EVENT_WAIT_TOOL_NAME,
        },
      },
      signal
    );
    const { events, nextEventId } = extractToolPayload(response.body);
    await emitEvents(events);
    if (nextEventId !== undefined) {
      currentCursor = nextEventId;
    }
  };

  const runLoop = async (): Promise<void> => {
    let backoffMs = initialBackoffMs;
    let reconnectAttempt = 0;

    while (!abortController.signal.aborted) {
      try {
        await pollOnce(abortController.signal);
        backoffMs = initialBackoffMs;
        reconnectAttempt = 0;
      } catch (error) {
        if (stopped || abortController.signal.aborted) {
          break;
        }
        sessionId = null;
        reconnectAttempt += 1;
        options.onError?.(
          error instanceof Error ? error : new Error(String(error))
        );
        await sleepWithAbort(backoffMs, abortController.signal);
        if (stopped || abortController.signal.aborted) {
          break;
        }
        options.onReconnect?.(reconnectAttempt);
        backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
      }
    }
  };

  const connect = async (): Promise<
    Trails.Result<void, Trails.TrailsError>
  > => {
    stopped = false;
    abortController = new AbortController();
    try {
      connection = await connectFn(() => {
        const instance = createServer(appModule.app, {
          createContext: () =>
            Trails.createTrailContext({
              permit: localOperatorPermit('dispatch-remote-lifecycle-channel'),
            }),
          description: observeOnly
            ? REMOTE_CLAUDE_LIFECYCLE_CHANNEL_OBSERVE_ONLY_INSTRUCTIONS
            : REMOTE_CLAUDE_LIFECYCLE_CHANNEL_INSTRUCTIONS,
          include: ['system.status'],
        });
        instance.registerCapabilities({
          experimental: {
            'claude/channel': {},
          },
        });
        const connectTransport = instance.connect.bind(instance);
        instance.connect = async (transport) => {
          await connectTransport(transport);
          instance.removeRequestHandler('server/discover');
        };
        server = instance;
        return instance;
      });
    } catch (error) {
      return Trails.Result.err(
        new Trails.InternalError(
          'Could not connect remote Claude lifecycle channel over stdio',
          { cause: error instanceof Error ? error : undefined }
        )
      );
    }

    try {
      await pollOnce(abortController.signal, 10);
    } catch (error) {
      if (error instanceof RemoteAuthError) {
        if (connection !== null) {
          await connection.close();
          connection = null;
        }
        server = null;
        return Trails.Result.err(new Trails.AuthError(error.message));
      }
      // Transient startup network error: let the background loop reconnect with backoff.
      sessionId = null;
      options.onError?.(
        error instanceof Error ? error : new Error(String(error))
      );
    }

    loopPromise = runLoop();
    return Trails.Result.ok();
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    abortController.abort();
    if (loopPromise !== null) {
      await loopPromise.catch(() => null);
      loopPromise = null;
    }
    if (connection !== null) {
      await connection.close();
      connection = null;
    }
    server = null;
    sessionId = null;
  };

  return Trails.Result.ok({
    connect,
    get cursor() {
      return currentCursor;
    },
    observeOnly,
    remoteUrl,
    stop,
  });
};
