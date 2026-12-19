import { z } from 'zod';

import type { ProviderArchiveOutcome } from '../store/identity/types.js';
import {
  discoverAntigravityEndpoint,
  isProfileName,
} from './antigravity-endpoint.js';
import type {
  AntigravityEndpoint,
  AntigravityEndpointOptions,
} from './antigravity-endpoint.js';
import type {
  ProviderArchiveAdapter,
  ProviderArchiveRequest,
} from './archive.js';

const SERVICE_PATH = '/product.v1.ConversationService';
const REQUEST_DEADLINE_MS = 10_000;
const RUNNING = 'RUN_STATE_RUNNING';
const CONNECT_CODE = /^[a-z_]{1,40}$/;

export type AntigravityArchiveAdapterOptions = Omit<
  AntigravityEndpointOptions,
  'env'
> &
  Readonly<{
    env?: AntigravityEndpointOptions['env'];
    fetch?: (input: string, init: RequestInit) => Promise<Response>;
  }>;

type Call =
  | Readonly<{ body: unknown; ok: true }>
  | Readonly<{ code: string; ok: false }>;

const conversationSchema = z.object({
  conversation: z
    .object({
      state: z.object({ runState: z.string().optional() }).optional(),
    })
    .optional(),
  state: z.object({ runState: z.string().optional() }).optional(),
});

const connectErrorSchema = z.object({ code: z.string() });

const failed = (error: string): ProviderArchiveOutcome => ({
  error,
  status: 'failed',
});

const unsupported = (reason: string): ProviderArchiveOutcome => ({
  reason,
  status: 'unsupported',
});

const lsUnavailable = (profile: string): ProviderArchiveOutcome => ({
  reason: `Antigravity language server for profile ${profile} is not running; retry once it is (antigravity_ls_unavailable)`,
  status: 'pending',
});

/** Reads a Connect error code without echoing the server's message. */
const errorCode = async (response: Response): Promise<string> => {
  try {
    const parsed = connectErrorSchema.safeParse(await response.json());
    if (parsed.success && CONNECT_CODE.test(parsed.data.code)) {
      return parsed.data.code;
    }
  } catch {
    // A body that is not a Connect error leaves only the HTTP status.
  }
  return `http_${response.status}`;
};

/**
 * Calls one ConversationService method over Connect's JSON protocol. A
 * network failure returns `unavailable`; the token is sent only as a header
 * and never appears in a result.
 */
const callService = async (
  endpoint: AntigravityEndpoint,
  method: 'GetConversation' | 'UpdateConversation',
  body: unknown,
  doFetch: NonNullable<AntigravityArchiveAdapterOptions['fetch']>
): Promise<Call> => {
  let response: Response;
  try {
    response = await doFetch(`${endpoint.baseUrl}${SERVICE_PATH}/${method}`, {
      body: JSON.stringify(body),
      headers: {
        'Connect-Protocol-Version': '1',
        'Content-Type': 'application/json',
        'x-antigravity-csrf-token': endpoint.csrfToken,
      },
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_DEADLINE_MS),
    });
  } catch {
    return { code: 'unavailable', ok: false };
  }
  if (!response.ok) {
    return { code: await errorCode(response), ok: false };
  }
  try {
    return { body: await response.json(), ok: true };
  } catch {
    // Only a lookup needs the body; an update that answered 2xx applied.
    return method === 'GetConversation'
      ? { code: 'unreadable_response', ok: false }
      : { body: {}, ok: true };
  }
};

const runStateOf = (body: unknown): string | undefined => {
  const parsed = conversationSchema.safeParse(body);
  if (!parsed.success) {
    return undefined;
  }
  return (
    parsed.data.conversation?.state?.runState ?? parsed.data.state?.runState
  );
};

/** Checks the request before any discovery or network call. */
const precheck = (
  request: ProviderArchiveRequest
): ProviderArchiveOutcome | null => {
  if (request.localHost === null) {
    return {
      reason:
        'Local host could not be determined; set DISPATCH_HOST_ID or DISPATCH_HOST_NAME and retry',
      status: 'pending',
    };
  }
  if (!request.localHost) {
    return unsupported(
      'Antigravity archive runs only on the host that owns the conversation'
    );
  }
  if (request.nativeKeys.length === 0) {
    return unsupported(
      'No Antigravity conversation is recorded for this agent'
    );
  }
  const invalid = request.nativeKeys.find(
    (key) => !isProfileName(key.profileKey)
  );
  return invalid === undefined
    ? null
    : unsupported('Antigravity profile must be a single directory name');
};

type Key = ProviderArchiveRequest['nativeKeys'][number];

const outcomeForError = (
  code: string,
  key: Key,
  method: string
): ProviderArchiveOutcome => {
  if (code === 'unavailable') {
    return lsUnavailable(key.profileKey);
  }
  if (code === 'not_found') {
    return failed(
      `Antigravity has no conversation ${key.nativeConversationId}`
    );
  }
  return failed(`Antigravity ${method} failed: ${code}`);
};

const syncKey = async (
  request: ProviderArchiveRequest,
  key: Key,
  options: AntigravityArchiveAdapterOptions
): Promise<ProviderArchiveOutcome | null> => {
  const endpoint = discoverAntigravityEndpoint(key.profileKey, {
    ...options,
    env: options.env ?? {},
  });
  if (endpoint === null) {
    return lsUnavailable(key.profileKey);
  }
  const doFetch = options.fetch ?? fetch;
  const conversationId = key.nativeConversationId;
  // A running conversation is left alone unless the operator forced the
  // archive; restoring one never needs the check.
  if (request.action === 'archive' && !request.force) {
    const current = await callService(
      endpoint,
      'GetConversation',
      { conversationId },
      doFetch
    );
    if (!current.ok) {
      return outcomeForError(current.code, key, 'GetConversation');
    }
    if (runStateOf(current.body) === RUNNING) {
      return failed(
        `Antigravity conversation ${conversationId} is running; retry once its turn ends`
      );
    }
  }
  const updated = await callService(
    endpoint,
    'UpdateConversation',
    {
      annotations: { archived: request.action === 'archive' },
      conversationId,
    },
    doFetch
  );
  return updated.ok
    ? null
    : outcomeForError(updated.code, key, 'UpdateConversation');
};

/**
 * Mirrors Dispatch's canonical archive into Antigravity by setting the
 * conversation's `archived` annotation through the profile's local language
 * server. It never writes Antigravity's files and never deletes a
 * conversation.
 */
export const createAntigravityArchiveAdapter = (
  options: AntigravityArchiveAdapterOptions = {}
): ProviderArchiveAdapter => ({
  provider: 'antigravity',
  sync: async (request) => {
    const refused = precheck(request);
    if (refused !== null) {
      return refused;
    }
    for (const key of request.nativeKeys) {
      const outcome = await syncKey(request, key, options);
      if (outcome !== null) {
        return outcome;
      }
    }
    return { status: 'synced' };
  },
});
