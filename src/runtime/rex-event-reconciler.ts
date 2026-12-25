import type * as Trails from '@ontrails/core';
import { z } from 'zod';

import type { IdentityStore } from '../store/identity/store.js';
import { reconcileManagedLaunches } from './managed-reconcile.js';
import type {
  ManagedReconcileClient,
  ManagedReconciliation,
} from './managed-reconcile.js';
import { createRexInvoker } from './rex-client.js';
import { createRexEventStream } from './rex-events.js';
import type {
  RexEvent,
  RexEventProcess,
  RexEventStreamHandle,
  RexEventStreamState,
} from './rex-events.js';

const resolveBlockScript = `
  local block_id = rex.args.block_id
  local expected_instance = rex.args.instance_id
  local status, status_err = rex.call("server.status")
  if status_err then error(tostring(status_err)) end
  if expected_instance and status.instance_id ~= expected_instance then
    return { instance_id = status.instance_id, mismatch = true }
  end
  local resolved, resolve_err = rex.call("target.resolve", {
    kinds = { "block" },
    queries = { block_id },
  })
  if not resolve_err and resolved and resolved.results and resolved.results[1] then
    local entry = resolved.results[1]
    if entry.status == "resolved" and entry.target and entry.target.block_id == block_id then
      return {
        block_id = entry.target.block_id,
        found = true,
        instance_id = status.instance_id,
        label = entry.target.label or "",
        placement = entry.target.window_id and "placed" or "detached",
        resolved_via = "target.resolve",
        session_id = entry.target.session_id,
        window_id = entry.target.window_id,
      }
    end
    if entry.status == "not_found" then
      return { found = false, instance_id = status.instance_id, resolved_via = "target.resolve" }
    end
  end
  local listed, list_err = rex.call("session.list")
  if list_err then error(tostring(list_err)) end
  for _, session in ipairs(listed.sessions or {}) do
    local sid = session.session_id
    rex.call("session.attach", { session_id = sid })
    local blocks_res = rex.call("session.list_blocks", { session_id = sid })
    for _, block in ipairs(blocks_res and blocks_res.blocks or {}) do
      if block.block_id == block_id then
        return {
          block_id = block.block_id,
          found = true,
          instance_id = status.instance_id,
          label = block.label or "",
          placement = block.placement == "placed" and "placed" or "detached",
          resolved_via = "session.list_blocks",
          session_id = sid,
          window_id = block.window_id,
        }
      end
    end
  end
  return { found = false, instance_id = status.instance_id, resolved_via = "session.list_blocks" }
`;

const resolveResponseSchema = z.discriminatedUnion('found', [
  z.object({
    block_id: z.string().startsWith('block:'),
    found: z.literal(true),
    instance_id: z.string().min(1),
    label: z.string(),
    placement: z.enum(['placed', 'detached']),
    resolved_via: z.enum(['target.resolve', 'session.list_blocks']),
    session_id: z.string().startsWith('session:'),
    window_id: z.string().startsWith('window:').nullish(),
  }),
  z.object({
    found: z.literal(false),
    instance_id: z.string().min(1),
    resolved_via: z.enum(['target.resolve', 'session.list_blocks']),
  }),
]);

const mismatchSchema = z.object({
  instance_id: z.string().min(1),
  mismatch: z.literal(true),
});

export type LiveRexBlockTarget = Readonly<{
  blockId: string;
  instanceId: string;
  label: string;
  placement: 'placed' | 'detached';
  resolvedVia: 'target.resolve' | 'session.list_blocks';
  sessionId: string;
  windowId: string | null;
}>;

export const resolveLiveBlockTarget = (
  server: string,
  blockId: string,
  options: Readonly<{
    expectedInstanceId?: string;
    invoke?: (args: string[]) => unknown;
  }> = {}
): LiveRexBlockTarget | null => {
  const invoke = options.invoke ?? createRexInvoker(server);
  const raw = invoke([
    'do',
    '-e',
    resolveBlockScript,
    '--args',
    JSON.stringify({
      block_id: blockId,
      instance_id: options.expectedInstanceId ?? null,
    }),
    '--json',
  ]);
  if (mismatchSchema.safeParse(raw).success) {
    return null;
  }
  const parsed = resolveResponseSchema.parse(raw);
  if (!parsed.found) {
    return null;
  }
  return {
    blockId: parsed.block_id,
    instanceId: parsed.instance_id,
    label: parsed.label,
    placement: parsed.placement,
    resolvedVia: parsed.resolved_via,
    sessionId: parsed.session_id,
    windowId: parsed.window_id ?? null,
  };
};

export type RexEventReconcilerOptions = Readonly<{
  baseBackoffMs?: number;
  client: ManagedReconcileClient;
  identity: IdentityStore;
  maxBackoffMs?: number;
  /** Watch events without reconciling, which records launch state. */
  observeOnly?: boolean;
  /** Runs each time the event stream starts or restarts. */
  onConnected?: () => void | Promise<void>;
  onEvent?: (event: RexEvent) => void | Promise<void>;
  /** Runs once for each connection, when its first event line arrives. */
  onFirstLine?: () => void | Promise<void>;
  onReconciled?: (
    trigger: RexEvent,
    results: readonly ManagedReconciliation[]
  ) => void | Promise<void>;
  onStateChange?: (state: RexEventStreamState) => void;
  server: string;
  signal?: AbortSignal;
  spawn?: (command: readonly string[]) => RexEventProcess;
  hostId: string;
}>;

const shouldCorroborateLaunchState = (event: RexEvent): boolean =>
  event.kind === 'block_closed' ||
  event.kind === 'child_exited' ||
  event.kind === 'session_destroyed';

/**
 * Watches Rex server events and corroborates cross-session absence via
 * `reconcileManagedLaunches` before marking any managed launch closed.
 * A single-session `block_closed` emitted during `session.transfer_window`
 * therefore never falsely marks a live worker exited.
 */
export const createRexEventReconciler = (
  options: RexEventReconcilerOptions
): RexEventStreamHandle =>
  createRexEventStream({
    baseBackoffMs: options.baseBackoffMs,
    maxBackoffMs: options.maxBackoffMs,
    onConnected: options.onConnected,
    onEvent: async (event) => {
      await options.onEvent?.(event);
      if (
        options.observeOnly === true ||
        !shouldCorroborateLaunchState(event)
      ) {
        return;
      }
      const reconciled = reconcileManagedLaunches(
        options.identity,
        options.hostId,
        options.client
      );
      if (reconciled.isOk()) {
        await options.onReconciled?.(event, reconciled.value);
      }
    },
    onFirstLine: options.onFirstLine,
    onStateChange: options.onStateChange,
    server: options.server,
    signal: options.signal,
    spawn: options.spawn,
  });

export const verifyTransferSafeClosure = (
  identity: IdentityStore,
  hostId: string,
  client: ManagedReconcileClient
): Trails.Result<readonly ManagedReconciliation[], Trails.TrailsError> =>
  reconcileManagedLaunches(identity, hostId, client);
