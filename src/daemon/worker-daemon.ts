import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeProjectSubmit } from '../delivery/claude-project.js';
import { validateClaudeProjectExecutable } from '../providers/claude-project.js';
import { deliverNextNotification } from '../delivery/session-notifications.js';
import { deliverCodexMessage } from '../delivery/codex.js';
import type { CodexQueueSubmitter } from '../delivery/codex.js';
import type { LifecycleWebhookEmitter } from '../events/webhooks.js';
import {
  captureLifecycleNotification,
  initializeSubscriptions,
} from '../events/notification-journal.js';
import { dailyHookFiles } from '../ingress/daily-hook-files.js';
import {
  canonicalHookSourceKey,
  importHookFile,
} from '../ingress/hook-file.js';
import { isCodexQueueThreadId } from '../providers/codex-queue.js';
import type { AgentStopClient } from '../runtime/agent-stop.js';
import { createDefaultProviderArchiveRegistry } from '../providers/archive.js';
import type { ConversationArchiver } from '../runtime/conversation-archive.js';
import {
  executeArmedTeardownIfPending,
  claimRefusedArmReport,
  getArmedTeardown,
  listUnreportedRefusedArms,
} from '../runtime/agent-stop.js';
import { reconcileManagedLaunches } from '../runtime/managed-reconcile.js';
import type { ManagedReconcileClient } from '../runtime/managed-reconcile.js';
import { inspectTerminalScreen } from '../runtime/output-visibility.js';
import { createRexAgentStopClient } from '../runtime/rex-agent-stop.js';
import type { RexCapabilities } from '../runtime/rex-capabilities.js';
import { discoverRexCapabilities } from '../runtime/rex-capabilities.js';
import {
  createRexEventReconciler,
  resolveLiveBlockTarget,
} from '../runtime/rex-event-reconciler.js';
import type {
  RexEvent,
  RexEventProcess,
  RexEventStreamHandle,
  RexEventStreamState,
} from '../runtime/rex-events.js';
import { createRexManagedReconcileClient } from '../runtime/rex-managed-reconcile.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import {
  migrateWorkerOwnership,
  notifyParentOfChildTransition,
} from '../runtime/worker-ownership.js';
import { isTransientStoreError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { Provider } from '../store/identity/types.js';
import { InboxStore } from '../store/inbox/store.js';
import { isBlockingNotificationType } from '../store/observations/records.js';
import { ObservationStore } from '../store/observations/store.js';
import { createArmedTeardownRetry } from './armed-teardown-retry.js';
import { HumanDraftWaitGuard } from './draft-wait.js';
import { createExitReports, ensureCursorTable } from './exit-reports.js';
import { createHeldBackDeliveries } from './held-back-deliveries.js';
import type { DeliveryTick } from './held-back-deliveries.js';
import { createLaunchInventory } from './launch-inventory.js';
import type { LaunchInventory } from './launch-inventory.js';
import { createNoticeRetry } from './notice-retry.js';
import {
  hasHostedCorrespondence,
  isApprovedAutoDeliverySender,
} from './automatic-delivery.js';
import {
  pendingDeliveryByIdSql,
  pendingDeliveryPageSql,
} from './pending-delivery.js';
import type { PendingDeliveryRow } from './pending-delivery.js';

export type DispatchLifecycleEventKind =
  | 'message.delivered'
  | 'session.blocked'
  | 'session.exited'
  | 'session.replied'
  | 'session.started'
  | 'session.turn_stopped'
  | 'session.working';

export type DispatchLifecycleEvent = Readonly<{
  blockId: string | null;
  completionSeq: number | null;
  conversationId: string | null;
  correlationId: string | null;
  detail: Readonly<Record<string, unknown>>;
  eventId: string;
  kind: DispatchLifecycleEventKind;
  occurredAt: string;
  provider: Provider | null;
  hostId: string;
}>;

export type LifecycleEventListener = (
  event: DispatchLifecycleEvent
) => void | Promise<void>;

export type WorkerDaemonTickSummary = Readonly<{
  autoDelivered: number;
  deferredByDraftWait: number;
  hookFilesScanned: number;
  hookImportErrors: number;
  hookObservationsIngested: number;
  lifecycleEventsEmitted: number;
  probeFailures: number;
  repliesObserved: number;
}>;

export type ScreenTailProbe = (
  server: string,
  blockId: string,
  sessionId: string
) => { attached: boolean; screenTail: string | null };

export type WorkerDaemonOptions = Readonly<{
  /** Archives an agent whose armed teardown asked for it; defaults to the shipped adapters. */
  archiver?: ConversationArchiver;
  approvedSenderActorIds?: ReadonlySet<string>;
  claudePath?: string;
  notifyThreadIds?: ReadonlySet<string>;
  submitClaudeProject?: ClaudeProjectSubmit;
  clock?: () => Date;
  codexPath?: string;
  draftQuietWindowMs?: number;
  hookStateDir?: string;
  identity: IdentityStore;
  inbox?: InboxStore;
  maxDraftDeferMs?: number;
  observations?: ObservationStore;
  /** Emit lifecycle events only: no delivery, notices, teardown, cursors or launch reconciliation. */
  observeOnly?: boolean;
  onLifecycleEvent?: LifecycleEventListener;
  onRexStreamState?: (state: RexEventStreamState) => void;
  pollIntervalMs?: number;
  reconcileClient?: ManagedReconcileClient;
  rexCapabilities?: RexCapabilities;
  rexServer?: string;
  screenProbe?: ScreenTailProbe;
  spawnRexEvents?: (command: readonly string[]) => RexEventProcess;
  startRexEventStream?: boolean;
  hostId: string;
  stopClient?: AgentStopClient;
  submitCodexQueue?: CodexQueueSubmitter;
  webhookEmitter?: LifecycleWebhookEmitter;
}>;

export interface WorkerDaemonHandle {
  readonly draftWaitGuard: HumanDraftWaitGuard;
  readonly hookStateDir: string;
  readonly hostId: string;
  onLifecycleEvent(listener: LifecycleEventListener): () => void;
  runTick(): Promise<WorkerDaemonTickSummary>;
  stop(): Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 500;
const AUTO_DELIVERY_BUDGET_PER_TICK = 50;
const AUTO_DELIVERY_PAGE_SIZE = 200;
const AUTO_DELIVERY_PAGES_PER_TICK = 20;
const HOOK_PROVIDERS = ['codex', 'claude'] as const;

export const defaultHookStateDir = (
  env: Readonly<Record<string, string | undefined>> = process.env
): string => {
  if (env.DISPATCH_HOOK_STATE_DIR) {
    return env.DISPATCH_HOOK_STATE_DIR;
  }
  const stateRoot = env.XDG_STATE_HOME ?? join(homedir(), '.local/state');
  return join(stateRoot, 'dispatch-next/hooks');
};

interface ObservationRow {
  captured_at: string;
  conversation_id: string;
  event_name: string;
  host_id: string;
  metadata_json: string;
  provider: Provider | null;
  sequence: number;
}

interface ReplyFactRow {
  actor_id: string;
  host_id: string;
  id: number;
  message_id: string;
  recorded_at: string;
  related_message_id: string | null;
}

export const mapObservationToLifecycleKind = (
  eventName: string
): DispatchLifecycleEventKind | null => {
  if (eventName === 'SessionStart') {
    return 'session.started';
  }
  if (
    eventName === 'UserPromptSubmit' ||
    eventName === 'PreToolUse' ||
    eventName === 'PostToolUse' ||
    eventName === 'PostToolUseFailure'
  ) {
    return 'session.working';
  }
  if (eventName === 'Stop' || eventName === 'StopFailure') {
    return 'session.turn_stopped';
  }
  if (eventName === 'Notification') {
    return 'session.blocked';
  }
  if (eventName === 'SessionEnd') {
    return 'session.exited';
  }
  return null;
};

const defaultScreenProbe = (
  capabilities?: RexCapabilities
): ScreenTailProbe => {
  const probe: ScreenTailProbe = (server, blockId, sessionId) => {
    const target = resolveLiveBlockTarget(server, blockId);
    if (target === null || target.placement !== 'placed') {
      return { attached: false, screenTail: null };
    }
    const screen = inspectTerminalScreen(server, blockId, {
      authorizedBlockIds: new Set([blockId]),
      authorizedSessionId: sessionId,
      capabilities: capabilities ?? discoverRexCapabilities(server),
      maxBytes: 2048,
    });
    return {
      attached: true,
      screenTail: screen.isOk() ? screen.value.text : null,
    };
  };
  return probe;
};

const currentManagedBlockForConversation = (
  identity: IdentityStore,
  conversationId: string
): { blockId: string; server: string; sessionId: string } | null => {
  const binding = identity.currentBinding(conversationId);
  if (
    binding.isErr() ||
    binding.value === null ||
    binding.value.endedAt !== null
  ) {
    return null;
  }
  const { rexBlockId, rexServer, rexSessionId } = binding.value;
  if (rexBlockId === null || rexServer === null || rexSessionId === null) {
    return null;
  }
  return {
    blockId: rexBlockId,
    server: rexServer,
    sessionId: rexSessionId,
  };
};

const conversationForBlockId = (
  identity: IdentityStore,
  blockId: string
): { conversationId: string; provider: Provider } | null => {
  const row = identity
    .databaseConnection()
    .query<{ conversation_id: string; provider: Provider }, [string]>(
      `SELECT rb.conversation_id, c.provider
       FROM runtime_bindings rb
       JOIN conversations c ON c.id = rb.conversation_id
       WHERE rb.rex_block_id = ? AND rb.ended_at IS NULL
       ORDER BY rb.generation DESC
       LIMIT 1`
    )
    .get(blockId);
  if (row === null) {
    return null;
  }
  return { conversationId: row.conversation_id, provider: row.provider };
};

const parseDetailJson = (raw: string): Readonly<Record<string, unknown>> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
};

const validateNotificationConfiguration = (
  options: WorkerDaemonOptions
): void => {
  if (
    !options.observeOnly &&
    options.claudePath &&
    options.notifyThreadIds?.size &&
    options.approvedSenderActorIds?.size &&
    !options.submitClaudeProject
  ) {
    validateClaudeProjectExecutable(options.claudePath).unwrap();
  }
};

export const startWorkerDaemon = (
  options: WorkerDaemonOptions
): WorkerDaemonHandle => {
  validateNotificationConfiguration(options);
  const clock = options.clock ?? (() => new Date());
  const hookStateDir = options.hookStateDir ?? defaultHookStateDir();
  const observations =
    options.observations ?? new ObservationStore(options.identity);
  const inbox = options.inbox ?? new InboxStore(options.identity);
  const draftWaitGuard = new HumanDraftWaitGuard({
    maxDeferMs: options.maxDraftDeferMs,
    quietWindowMs: options.draftQuietWindowMs,
  });
  const screenProbe =
    options.screenProbe ?? defaultScreenProbe(options.rexCapabilities);
  const listeners = new Set<LifecycleEventListener>();
  if (options.onLifecycleEvent !== undefined) {
    listeners.add(options.onLifecycleEvent);
  }

  const database = options.identity.databaseConnection();
  migrateWorkerOwnership(database);
  const approvedSenders = options.approvedSenderActorIds ?? new Set<string>();

  const observeOnly = options.observeOnly === true;

  const loadOrInitCursor = (
    source: 'observations' | 'replies',
    currentMax: number
  ): number => {
    if (observeOnly) {
      return currentMax;
    }
    const existing = database
      .query<{ last_cursor: number }, [string, string]>(
        `SELECT last_cursor FROM worker_event_cursors
         WHERE host_id = ? AND source = ?`
      )
      .get(options.hostId, source);
    if (existing !== null) {
      return existing.last_cursor;
    }
    const nowIso = clock().toISOString();
    database.run(
      `INSERT INTO worker_event_cursors(host_id, source, last_cursor, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(host_id, source) DO NOTHING`,
      [options.hostId, source, currentMax, nowIso]
    );
    const saved = database
      .query<{ last_cursor: number }, [string, string]>(
        `SELECT last_cursor FROM worker_event_cursors
         WHERE host_id = ? AND source = ?`
      )
      .get(options.hostId, source);
    return saved?.last_cursor ?? currentMax;
  };

  const persistCursor = (
    source: 'observations' | 'replies',
    value: number
  ): void => {
    if (observeOnly) {
      return;
    }
    database.run(
      `INSERT INTO worker_event_cursors(host_id, source, last_cursor, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(host_id, source) DO UPDATE SET
         last_cursor = CASE WHEN excluded.last_cursor > worker_event_cursors.last_cursor THEN excluded.last_cursor ELSE worker_event_cursors.last_cursor END,
         updated_at = excluded.updated_at`,
      [options.hostId, source, value, clock().toISOString()]
    );
  };

  if (!observeOnly) {
    ensureCursorTable(database);
    initializeSubscriptions(database);
  }
  const exitReports = observeOnly
    ? null
    : createExitReports({ clock, database, hostId: options.hostId });

  const initialMaxObserved =
    database
      .query<{ seq: number | null }, []>(
        'SELECT max(sequence) AS seq FROM observation_events'
      )
      .get()?.seq ?? 0;
  const initialMaxReply =
    database
      .query<{ id: number | null }, []>(
        "SELECT max(id) AS id FROM inbox_message_facts WHERE fact_type = 'reply'"
      )
      .get()?.id ?? 0;

  let lastObservedSequence = loadOrInitCursor(
    'observations',
    initialMaxObserved
  );
  let lastReplyFactId = loadOrInitCursor('replies', initialMaxReply);

  let stopped = false;
  let notificationInFlight: Promise<void> | null = null;
  const deliverNotification = () => {
    const { claudePath, notifyThreadIds } = options;
    if (
      !claudePath ||
      !notifyThreadIds?.size ||
      !approvedSenders.size ||
      notificationInFlight !== null
    ) {
      return;
    }
    // Provider I/O may take seconds. Keep observations moving and wait for
    // any active submission before closing the shared store on shutdown.
    notificationInFlight = (async () => {
      try {
        await deliverNextNotification({
          approvedSenderActorIds: approvedSenders,
          claudePath,
          hostId: options.hostId,
          identity: options.identity,
          inbox,
          notifyThreadIds,
          submit: options.submitClaudeProject,
        });
      } catch {
        // A failed DB transaction leaves the same durable key pending.
        // Only a reserved attempt can be submitted to the provider.
      } finally {
        notificationInFlight = null;
      }
    })();
  };
  let tickInFlight: Promise<WorkerDaemonTickSummary> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let webhookFlushInFlight: Promise<void> | null = null;
  let webhookFlushPending = false;
  let webhookTimer: ReturnType<typeof setInterval> | null = null;
  let rexStream: RexEventStreamHandle | null = null;
  // Where the pending-delivery scan resumes when one tick could not reach the end.
  let deliveryScanCursor: { createdAt: string; id: string } | null = null;
  const heldBackDeliveries = createHeldBackDeliveries({
    rewindScan: (row) => {
      if (
        deliveryScanCursor !== null &&
        (row.created_at < deliveryScanCursor.createdAt ||
          (row.created_at === deliveryScanCursor.createdAt &&
            row.id < deliveryScanCursor.id))
      ) {
        deliveryScanCursor = { createdAt: row.created_at, id: row.id };
      }
    },
    stillPending: (row) => {
      const hostedOwned = hasHostedCorrespondence(database);
      return database
        .query<PendingDeliveryRow, [string, string]>(
          pendingDeliveryByIdSql({ excludeHostedOwned: hostedOwned })
        )
        .get(options.hostId, row.id);
    },
  });

  const triggerWebhookFlush = (): void => {
    const emitter = options.webhookEmitter;
    if (emitter === undefined || stopped) {
      return;
    }
    if (webhookFlushInFlight !== null) {
      webhookFlushPending = true;
      return;
    }
    const run = (async (): Promise<void> => {
      try {
        do {
          webhookFlushPending = false;
          try {
            await emitter.flushDue();
          } catch {
            // Isolate webhook network failures from daemon loop.
          }
        } while (webhookFlushPending);
      } finally {
        webhookFlushInFlight = null;
      }
    })();
    webhookFlushInFlight = run;
  };

  const resolveRexServer = (): string | null => {
    if (options.rexServer !== undefined) {
      return options.rexServer;
    }
    const workspace = getOwnedRexWorkspace(options.identity, options.hostId);
    return workspace.isOk() ? workspace.value.server : null;
  };

  const notifyListeners = async (
    event: DispatchLifecycleEvent
  ): Promise<void> => {
    for (const listener of listeners) {
      try {
        await listener(event);
      } catch {
        // Isolate subscriber failures so the daemon loop never stalls.
      }
    }
  };

  const emitLifecycle = async (
    event: DispatchLifecycleEvent,
    cursorUpdate?: Readonly<{
      source: 'observations' | 'replies';
      value: number;
    }>,
    /** Runs with the commit. Returning false drops the event as already emitted. */
    claim?: () => boolean
  ): Promise<void> => {
    if (
      !observeOnly ||
      cursorUpdate !== undefined ||
      claim !== undefined ||
      options.webhookEmitter !== undefined
    ) {
      let claimed = true;
      const commitStep = database.transaction(() => {
        claimed = claim?.() ?? true;
        if (!claimed) {
          return;
        }
        if (!observeOnly) {
          captureLifecycleNotification(
            database,
            event,
            cursorUpdate?.source === 'observations'
              ? cursorUpdate.value
              : undefined
          );
        }
        if (options.webhookEmitter !== undefined) {
          options.webhookEmitter.enqueue(event);
        }
        if (cursorUpdate !== undefined) {
          persistCursor(cursorUpdate.source, cursorUpdate.value);
        }
      });
      commitStep.immediate();
      if (!claimed) {
        return;
      }
      if (options.webhookEmitter !== undefined) {
        triggerWebhookFlush();
      }
    }
    await notifyListeners(event);
  };

  const tailHooks = (): { errors: number; files: number; ingested: number } => {
    const files = dailyHookFiles(hookStateDir, clock());
    let ingested = 0;
    let errors = 0;
    for (const file of files) {
      for (const provider of HOOK_PROVIDERS) {
        const result = importHookFile(observations, {
          hostId: options.hostId,
          key: canonicalHookSourceKey(provider, file.path, file.day),
          path: file.path,
          profileKey: 'default',
          provider,
        });
        if (result.isOk()) {
          ingested += result.value.observations;
        } else {
          errors += 1;
        }
      }
    }
    return { errors, files: files.length, ingested };
  };

  const runArmedTeardown = async (conversationId: string): Promise<boolean> => {
    if (getArmedTeardown(options.identity, conversationId) === null) {
      return true;
    }
    const stopTargetServer =
      currentManagedBlockForConversation(options.identity, conversationId)
        ?.server ?? resolveRexServer();
    const stopClient =
      options.stopClient ??
      (stopTargetServer === null
        ? null
        : createRexAgentStopClient(stopTargetServer));
    if (stopClient === null) {
      return false;
    }
    const outcome = await executeArmedTeardownIfPending(
      options.identity,
      conversationId,
      stopClient,
      observations,
      options.archiver ?? {
        env: process.env,
        localHostId: options.hostId,
        registry: createDefaultProviderArchiveRegistry(process.env),
      }
    );
    return outcome.isOk();
  };
  const armedTeardowns = createArmedTeardownRetry({
    clock,
    hostId: options.hostId,
    identity: options.identity,
    observations,
    run: runArmedTeardown,
  });

  const noticeRetry = createNoticeRetry();

  const emitNewObservationEvents = async (): Promise<number> => {
    // Both journals are global. Page in sequence order and advance this
    // host's cursor past foreign rows without acting on them.
    const rows = database
      .query<ObservationRow, [number]>(
        `SELECT o.sequence, c.id AS conversation_id, o.event_name, o.provider,
                o.captured_at, o.metadata_json, c.host_id
         FROM observation_events o
         JOIN conversations c ON c.id = o.conversation_id
         WHERE o.sequence > ? AND o.kind = 'native'
         ORDER BY o.sequence ASC
         LIMIT 200`
      )
      .all(lastObservedSequence);
    let emitted = 0;
    for (const row of rows) {
      const detail = parseDetailJson(row.metadata_json);
      const kind = mapObservationToLifecycleKind(row.event_name);
      if (
        row.host_id !== options.hostId ||
        kind === null ||
        (kind === 'session.blocked' &&
          !isBlockingNotificationType(detail.notification_type))
      ) {
        persistCursor('observations', row.sequence);
        lastObservedSequence = row.sequence;
        continue;
      }
      const block = currentManagedBlockForConversation(
        options.identity,
        row.conversation_id
      );
      const projection = observations.getProjection(row.conversation_id);
      const completionSeq = projection.isOk()
        ? projection.value.completion.completionSeq
        : null;
      // The notice is keyed by this event, so it is written before the cursor
      // moves past the event: an interrupted tick repeats it without a copy,
      // and a notice that could not be stored holds the event for the next tick.
      if (
        !observeOnly &&
        (kind === 'session.blocked' || kind === 'session.exited')
      ) {
        const notice = notifyParentOfChildTransition(options.identity, inbox, {
          childConversationId: row.conversation_id,
          detail:
            kind === 'session.blocked'
              ? `Child worker emitted ${row.event_name}`
              : 'Child worker session ended',
          eventId: `obs:${row.sequence}`,
          kind: kind === 'session.blocked' ? 'blocked' : 'exited',
        });
        if (noticeRetry.shouldRetry(`obs:${row.sequence}`, notice)) {
          break;
        }
      }
      await emitLifecycle(
        {
          blockId: block?.blockId ?? null,
          completionSeq,
          conversationId: row.conversation_id,
          correlationId:
            typeof detail.correlation_id === 'string'
              ? detail.correlation_id
              : null,
          detail: { ...detail, hookEventName: row.event_name },
          eventId: `obs:${row.sequence}`,
          hostId: options.hostId,
          kind,
          occurredAt: row.captured_at,
          provider: row.provider,
        },
        { source: 'observations', value: row.sequence }
      );
      lastObservedSequence = row.sequence;
      emitted += 1;

      if (!observeOnly && kind === 'session.turn_stopped') {
        await armedTeardowns.attempt(row.conversation_id);
      }
    }
    return emitted;
  };

  const emitNewReplyEvents = async (): Promise<number> => {
    const rows = database
      .query<ReplyFactRow, [number]>(
        `SELECT f.id, f.message_id, f.actor_id, f.related_message_id,
                f.recorded_at, m.host_id
         FROM inbox_message_facts f
         JOIN inbox_messages m ON m.id = f.message_id
         WHERE f.fact_type = 'reply' AND f.id > ?
         ORDER BY f.id ASC
         LIMIT 200`
      )
      .all(lastReplyFactId);
    let count = 0;
    for (const row of rows) {
      if (row.host_id !== options.hostId) {
        persistCursor('replies', row.id);
        lastReplyFactId = row.id;
        continue;
      }
      const block = currentManagedBlockForConversation(
        options.identity,
        row.actor_id
      );
      await emitLifecycle(
        {
          blockId: block?.blockId ?? null,
          completionSeq: null,
          conversationId: row.actor_id,
          correlationId: row.message_id,
          detail: {
            messageId: row.message_id,
            replyMessageId: row.related_message_id,
          },
          eventId: `reply:${row.id}`,
          hostId: options.hostId,
          kind: 'session.replied',
          occurredAt: row.recorded_at,
          provider: null,
        },
        { source: 'replies', value: row.id }
      );
      lastReplyFactId = row.id;
      count += 1;
    }
    return count;
  };

  /** Why the recipient's pane cannot take a message now; null when it can. */
  const paneHoldsDelivery = (
    block: Readonly<{ blockId: string; server: string; sessionId: string }>,
    nowMs: number
  ): 'draft_wait' | 'probe_failure' | null => {
    let probe: { attached: boolean; screenTail: string | null };
    try {
      probe = screenProbe(block.server, block.blockId, block.sessionId);
    } catch {
      return 'probe_failure';
    }
    const decision = draftWaitGuard.evaluate({
      attached: probe.attached,
      blockId: block.blockId,
      nowMs,
      screenTail: probe.screenTail,
    });
    return decision.allow ? null : 'draft_wait';
  };

  /** Delivers one message and settles its place in the order; true when it was accepted. */
  const deliverPending = async (
    row: PendingDeliveryRow,
    blockId: string | null,
    order: DeliveryTick
  ): Promise<boolean> => {
    const attempt = await deliverCodexMessage({
      codexPath: options.codexPath,
      idempotencyKey: `daemon-auto:${row.id}`,
      inbox,
      localHostId: options.hostId,
      messageId: row.id,
      submit: options.submitCodexQueue,
    });
    if (attempt.isErr() && isTransientStoreError(attempt.error)) {
      // The next tick asks the store again. A message whose submission had
      // already begun is no longer pending then, so it is never sent twice.
      order.holdBack(row, 'store_failure');
      return false;
    }
    order.done(row);
    if (attempt.isErr() || attempt.value.status !== 'accepted_pending') {
      return false;
    }
    await emitLifecycle({
      blockId,
      completionSeq: null,
      conversationId: row.recipient_actor_id,
      correlationId: row.id,
      detail: {
        attemptId: attempt.value.id,
        messageId: row.id,
        status: attempt.value.status,
      },
      eventId: `deliver:${attempt.value.id}`,
      hostId: options.hostId,
      kind: 'message.delivered',
      occurredAt: clock().toISOString(),
      provider: 'codex',
    });
    return true;
  };

  const autoDeliverPending = async (): Promise<{
    delivered: number;
    deferred: number;
    emitted: number;
    probeFailures: number;
  }> => {
    // Hosted work has a separate grant check and recovery owner, including after a rejected attempt.
    const hostedOwned = hasHostedCorrespondence(database);
    const pendingPage = database.query<
      PendingDeliveryRow,
      [string, string, string]
    >(
      pendingDeliveryPageSql({
        excludeHostedOwned: hostedOwned,
        pageSize: AUTO_DELIVERY_PAGE_SIZE,
      })
    );

    let delivered = 0;
    let deferred = 0;
    let emitted = 0;
    let probeFailures = 0;
    const nowMs = clock().getTime();

    // Held rows (unapproved sender, no queue thread id) get no attempt, so a
    // fixed window of the oldest rows could hide every newer deliverable one.
    // Page past them, and resume from the cursor when a tick runs out of pages.
    let cursor = deliveryScanCursor ?? { createdAt: '', id: '' };
    let reachedEnd = false;
    const pending: PendingDeliveryRow[] = [];
    for (let page = 0; page < AUTO_DELIVERY_PAGES_PER_TICK; page += 1) {
      const rows = pendingPage.all(options.hostId, cursor.createdAt, cursor.id);
      const last = rows.at(-1);
      if (last === undefined) {
        reachedEnd = true;
        break;
      }
      cursor = { createdAt: last.created_at, id: last.id };
      for (const row of rows) {
        if (
          isCodexQueueThreadId(row.recipient_native_conversation_id) &&
          isApprovedAutoDeliverySender(
            database,
            approvedSenders,
            row.sender_actor_id,
            row.recipient_actor_id
          )
        ) {
          pending.push(row);
        }
      }
      if (pending.length >= AUTO_DELIVERY_BUDGET_PER_TICK) {
        const lastTaken = pending[AUTO_DELIVERY_BUDGET_PER_TICK - 1];
        if (lastTaken !== undefined) {
          pending.length = AUTO_DELIVERY_BUDGET_PER_TICK;
          cursor = { createdAt: lastTaken.created_at, id: lastTaken.id };
        }
        break;
      }
      if (rows.length < AUTO_DELIVERY_PAGE_SIZE) {
        reachedEnd = true;
        break;
      }
    }
    deliveryScanCursor = reachedEnd ? null : cursor;

    const order = heldBackDeliveries.startTick(pending);
    for (const row of order.rows) {
      if (order.waitsBehind(row)) {
        // Not probed: it goes out after the message ahead of it.
        continue;
      }
      const block = currentManagedBlockForConversation(
        options.identity,
        row.recipient_actor_id
      );
      const paneHold = block === null ? null : paneHoldsDelivery(block, nowMs);
      if (paneHold !== null) {
        probeFailures += paneHold === 'probe_failure' ? 1 : 0;
        deferred += paneHold === 'draft_wait' ? 1 : 0;
        order.holdBack(row, paneHold);
        continue;
      }
      if (await deliverPending(row, block?.blockId ?? null, order)) {
        delivered += 1;
        emitted += 1;
      }
    }
    return {
      deferred: deferred + order.waitedOnDrafts(),
      delivered,
      emitted,
      probeFailures,
    };
  };

  const handleRexEvent = async (event: RexEvent): Promise<void> => {
    if (event.kind === 'program_status_changed' && event.blockId !== null) {
      const payload =
        typeof event.payload === 'object' && event.payload !== null
          ? (event.payload as Record<string, unknown>)
          : {};
      const { state } = payload;
      if (state === 'blocked' || state === 'error') {
        const occurredAt = clock().toISOString();
        const bound = conversationForBlockId(options.identity, event.blockId);
        await emitLifecycle({
          blockId: event.blockId,
          completionSeq: null,
          conversationId: bound?.conversationId ?? null,
          correlationId: null,
          detail: {
            kind: payload.kind ?? null,
            rexState: state,
            sessionId: event.sessionId,
          },
          eventId: `rex:${event.kind}:${event.blockId}:${occurredAt}`,
          hostId: options.hostId,
          kind: 'session.blocked',
          occurredAt,
          provider: bound?.provider ?? null,
        });
        if (!observeOnly && bound !== null) {
          notifyParentOfChildTransition(options.identity, inbox, {
            childConversationId: bound.conversationId,
            detail: `Rex program_status reported ${String(state)}`,
            eventId: `rex:${event.blockId}:${occurredAt}`,
            kind: 'blocked',
          });
        }
      }
    }
  };

  const reportPendingExits = async (trigger: string): Promise<void> => {
    for (const item of exitReports?.pending() ?? []) {
      // The block of the launch that closed. The conversation may already run
      // in another block, whose draft wait is not this exit's to clear.
      const { blockId } = item;
      if (blockId !== null) {
        draftWaitGuard.clearBlock(blockId);
      }
      const eventId = `rex-exit:${item.idempotencyKey}:${item.generation}`;
      // The notice is keyed by this exit, so it is written before the exit is
      // recorded as reported: an interrupted run repeats it without a copy,
      // and a notice that could not be stored leaves the exit for the next pass.
      const notice = notifyParentOfChildTransition(options.identity, inbox, {
        childConversationId: item.conversationId,
        detail: `Managed Rex worker closed (${item.state})`,
        eventId,
        kind: 'exited',
      });
      if (noticeRetry.shouldRetry(eventId, notice)) {
        continue;
      }
      await emitLifecycle(
        {
          blockId,
          completionSeq: null,
          conversationId: item.conversationId,
          correlationId: null,
          detail: {
            exitCode: item.exitCode,
            idempotencyKey: item.idempotencyKey,
            launchGeneration: item.generation,
            state: item.state,
            trigger,
          },
          eventId,
          hostId: options.hostId,
          kind: 'session.exited',
          occurredAt: clock().toISOString(),
          provider: null,
        },
        undefined,
        () => exitReports?.claim(item) ?? false
      );
    }
  };

  let exitReporting: Promise<void> = Promise.resolve();
  /** Reports closed launches from recorded state, one pass at a time. */
  const reportClosedLaunches = async (trigger: string): Promise<void> => {
    const previous = exitReporting;
    const pass = (async (): Promise<void> => {
      try {
        await previous;
      } catch {
        // That pass's caller saw the failure; this pass starts clean.
      }
      await reportPendingExits(trigger);
    })();
    exitReporting = pass;
    await pass;
  };

  /** Tells the parent and every listener that an armed stop was given up. */
  const reportRefusedArmedStops = async (): Promise<void> => {
    for (const arm of listUnreportedRefusedArms(
      options.identity,
      options.hostId
    )) {
      const eventId = `armed-stop-refused:${arm.conversationId}:${arm.armedAt}`;
      const message = `Rex refused its armed exit ${arm.exitRefusals} times and it is not sent again; stop the agent again, with force if Rex still refuses`;
      const notice = notifyParentOfChildTransition(options.identity, inbox, {
        childConversationId: arm.conversationId,
        detail: message,
        eventId,
        kind: 'blocked',
      });
      if (noticeRetry.shouldRetry(eventId, notice)) {
        continue;
      }
      await emitLifecycle(
        {
          blockId: arm.expectedBlockId,
          completionSeq: null,
          conversationId: arm.conversationId,
          correlationId: null,
          detail: {
            message,
            refusals: arm.exitRefusals,
            trigger: 'armed_stop_refused',
          },
          eventId,
          hostId: options.hostId,
          kind: 'session.blocked',
          occurredAt: clock().toISOString(),
          provider: null,
        },
        undefined,
        () => claimRefusedArmReport(options.identity, arm)
      );
    }
  };

  let launchInventory: LaunchInventory | null = null;
  const ensureRexEventStream = (): void => {
    if (
      stopped ||
      options.startRexEventStream === false ||
      rexStream !== null
    ) {
      return;
    }
    const server = resolveRexServer();
    if (server === null) {
      return;
    }
    const client =
      options.reconcileClient ?? createRexManagedReconcileClient(server);
    launchInventory = observeOnly
      ? null
      : createLaunchInventory({
          clock,
          report: reportClosedLaunches,
          run: () => {
            const launches = reconcileManagedLaunches(
              options.identity,
              options.hostId,
              client
            );
            return (
              launches.isOk() &&
              launches.value.every((launch) => launch.state !== 'unknown')
            );
          },
        });
    rexStream = createRexEventReconciler({
      client,
      hostId: options.hostId,
      identity: options.identity,
      observeOnly,
      // Whatever closed while no stream was watching shows up in a fresh
      // inventory. Rex does not say when it starts sending events to a new
      // stream, so the inventory is taken again at the stream's first event.
      onConnected: async () => {
        await launchInventory?.take('stream_connected');
      },
      onEvent: handleRexEvent,
      onFirstLine: async () => {
        await launchInventory?.take('stream_connected');
      },
      onReconciled: async (trigger) => {
        await reportClosedLaunches(trigger.kind);
      },
      onStateChange: options.onRexStreamState,
      server,
      spawn: options.spawnRexEvents,
    });
  };

  const executeTick = async (): Promise<WorkerDaemonTickSummary> => {
    ensureRexEventStream();
    const hooks = tailHooks();
    const obsEmitted = await emitNewObservationEvents();
    const repliesObserved = await emitNewReplyEvents();
    if (!observeOnly) {
      await armedTeardowns.retryDue();
      await reportRefusedArmedStops();
      await launchInventory?.retryDue();
      // A launch closed by another process is reported from its record.
      await reportClosedLaunches('launch_record');
      deliverNotification();
    }
    const delivery = observeOnly
      ? { deferred: 0, delivered: 0, emitted: 0, probeFailures: 0 }
      : await autoDeliverPending();
    // Kick off single-flight background webhook delivery without stalling ticks.
    if (options.webhookEmitter !== undefined) {
      triggerWebhookFlush();
    }
    return {
      autoDelivered: delivery.delivered,
      deferredByDraftWait: delivery.deferred,
      hookFilesScanned: hooks.files,
      hookImportErrors: hooks.errors,
      hookObservationsIngested: hooks.ingested,
      lifecycleEventsEmitted: obsEmitted + repliesObserved + delivery.emitted,
      probeFailures: delivery.probeFailures,
      repliesObserved,
    };
  };

  const runTick = async (): Promise<WorkerDaemonTickSummary> => {
    if (tickInFlight !== null) {
      return await tickInFlight;
    }
    const active = (async (): Promise<WorkerDaemonTickSummary> => {
      try {
        return await executeTick();
      } finally {
        tickInFlight = null;
      }
    })();
    tickInFlight = active;
    return await active;
  };

  ensureRexEventStream();

  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (pollIntervalMs > 0) {
    timer = setInterval(() => {
      if (!stopped) {
        void (async () => {
          try {
            await runTick();
          } catch {
            // Isolate background tick errors.
          }
        })();
      }
    }, pollIntervalMs);
    if (options.webhookEmitter !== undefined) {
      webhookTimer = setInterval(() => {
        if (!stopped) {
          triggerWebhookFlush();
        }
      }, pollIntervalMs);
    }
  }

  return {
    draftWaitGuard,
    hookStateDir,
    hostId: options.hostId,
    onLifecycleEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    runTick,
    stop: async () => {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (webhookTimer !== null) {
        clearInterval(webhookTimer);
        webhookTimer = null;
      }
      if (rexStream !== null) {
        await rexStream.close();
        rexStream = null;
      }
      if (tickInFlight !== null) {
        await tickInFlight.catch(() => null);
      }
      await notificationInFlight;
      if (webhookFlushInFlight !== null) {
        await webhookFlushInFlight.catch(() => null);
      }
    },
  };
};
