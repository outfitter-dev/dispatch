import type { Database } from 'bun:sqlite';
import {
  ConflictError,
  NotFoundError,
  Result,
  ValidationError,
} from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';

import {
  ensureCursorTable,
  lastClosedGeneration,
  createExitReports,
} from '../daemon/exit-reports.js';
import {
  CLAUDE_PROJECT_PROFILE,
  getClaudeProjectTarget,
} from '../delivery/claude-project-targets.js';
import { internalError } from '../store/identity/errors.js';
import { resolveLocalHostId } from '../store/identity/local-host.js';
import type { IdentityStore } from '../store/identity/store.js';
import { transactionResult } from '../store/identity/transaction.js';
import { migrateObservationDatabase } from '../store/observations/schema.js';
import type {
  NotifyRequest,
  Subscribe,
  Subscription,
} from './notification-contract.js';
import {
  correlation,
  initializeSubscriptions,
  readSubscription,
  recordFiring,
  subscriptionStatus,
} from './notification-journal.js';

export const activeThread = (
  identity: IdentityStore,
  hostId: string,
  targetId: string
) => {
  const enrolled = getClaudeProjectTarget(identity, targetId);
  if (enrolled.isErr()) {
    return enrolled;
  }
  const target = enrolled.value;
  const current = identity.currentBinding(target.conversationId);
  if (current.isErr()) {
    return current;
  }
  const binding = current.value;
  if (
    target.hostId !== hostId ||
    target.conversationId !== targetId ||
    target.role !== 'thread' ||
    target.threadId === null ||
    target.state !== 'active' ||
    binding?.authority !== 'manage' ||
    binding.endedAt !== null ||
    binding.provider !== 'claude' ||
    binding.profileKey !== CLAUDE_PROJECT_PROFILE ||
    binding.hostId !== hostId ||
    binding.generation !== target.bindingGeneration ||
    binding.nativeConversationId !== target.nativeSessionId ||
    identity.isConversationArchived(targetId)
  ) {
    return Result.err(
      new ConflictError(
        'Use a local session and a distinct, active enrolled Claude Project thread. Coordinators require verified resolution.'
      )
    );
  }

  return Result.ok(target);
};

const subscribe = (
  identity: IdentityStore,
  hostId: string,
  request: Subscribe
): Result<void, TrailsError> => {
  const db = identity.databaseConnection();
  const source = identity.getConversation(request.sourceId);
  if (source.isErr()) {
    return source;
  }
  if (
    source.value.hostId !== hostId ||
    request.sourceId === request.targetId ||
    identity.isConversationArchived(request.sourceId)
  ) {
    return Result.err(
      new ConflictError('Use a distinct, active session on this host')
    );
  }
  const enrolled = activeThread(identity, hostId, request.targetId);
  if (enrolled.isErr()) {
    return enrolled;
  }
  const target = enrolled.value;

  // Start tracking now even if the first daemon starts after the event.
  // Preserve any existing worker position and ignore earlier observation backlog.
  migrateObservationDatabase(db);
  ensureCursorTable(db);
  createExitReports({ clock: () => new Date(), database: db, hostId });
  const now = new Date().toISOString();
  const after =
    db
      .query<{ seq: number }, []>(
        'SELECT coalesce(max(sequence),0) AS seq FROM observation_events'
      )
      .get()?.seq ?? 0;
  db.run(
    `INSERT INTO worker_event_cursors(host_id,source,last_cursor,updated_at)
    VALUES(?,'observations',?,?) ON CONFLICT DO NOTHING`,
    [hostId, after, now]
  );
  db.run(
    `INSERT INTO session_subscriptions
    (host_id,id,source_id,target_id,target_generation,target_session,request,created_at,after_sequence,after_closed_generation,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,'active')`,
    [
      hostId,
      request.subscriptionId,
      request.sourceId,
      target.conversationId,
      target.bindingGeneration,
      target.nativeSessionId,
      JSON.stringify(request),
      now,
      after,
      lastClosedGeneration(db, hostId, request.sourceId),
    ]
  );
  return Result.ok();
};

const complete = (
  db: Database,
  hostId: string,
  subscription: Subscribe,
  state: Subscription['state'],
  input: Extract<NotifyRequest, { action: 'complete' }>
): Result<void, TrailsError> => {
  if (
    input.sourceId !== subscription.sourceId ||
    input.runId !== subscription.runId ||
    !subscription.signals.includes('session.completed')
  ) {
    return Result.err(
      new ConflictError(
        'Completion does not match the subscribed session, run or signal'
      )
    );
  }
  const eventKey = correlation(
    hostId,
    input.sourceId,
    JSON.stringify(['complete', input.runId, input.operationKey])
  );
  const existing = db
    .query<{ payload: string }, [string, string, string]>(
      'SELECT payload FROM session_firings WHERE host_id=? AND subscription_id=? AND event_key=?'
    )
    .get(hostId, input.subscriptionId, eventKey);
  const links = input.links ?? subscription.links;
  if (existing !== null) {
    const prior = JSON.parse(existing.payload);
    return prior.result === input.result &&
      JSON.stringify(prior.links) === JSON.stringify(links)
      ? Result.ok()
      : Result.err(
          new ConflictError(
            'Completion key was already used for a different result'
          )
        );
  }
  if (state !== 'active') {
    return Result.err(new ConflictError('Subscription is no longer active'));
  }
  recordFiring(db, hostId, subscription, {
    correlationId: eventKey,
    links,
    occurredAt: new Date().toISOString(),
    result: input.result,
    signal: 'session.completed',
  });
  return Result.ok();
};

export const notifySession = (
  identity: IdentityStore,
  env: Record<string, string | undefined>,
  input: NotifyRequest
): Result<Subscription, TrailsError> => {
  const db = identity.databaseConnection();
  try {
    const hostId = resolveLocalHostId(db, env);
    if (hostId === null) {
      return Result.err(
        new ValidationError('Select a registered local Dispatch host')
      );
    }
    initializeSubscriptions(db);
    return transactionResult<Subscription, TrailsError>(db, () => {
      const { subscriptionId: id } = input;
      const row = readSubscription(db, hostId, id);
      if (input.action === 'subscribe') {
        if (row === null) {
          const created = subscribe(identity, hostId, input);
          if (created.isErr()) {
            return created;
          }
        } else if (row.request !== JSON.stringify(input)) {
          return Result.err(
            new ConflictError(
              'Subscription ID already belongs to another request'
            )
          );
        }
      } else if (row === null) {
        return Result.err(
          new NotFoundError('Subscription not found on this host')
        );
      } else if (input.action === 'cancel') {
        db.run(
          "UPDATE session_subscriptions SET state='cancelled' WHERE host_id=? AND id=? AND state='active'",
          [hostId, id]
        );
      } else if (input.action === 'complete') {
        const fired = complete(
          db,
          hostId,
          JSON.parse(row.request),
          row.state,
          input
        );
        if (fired.isErr()) {
          return fired;
        }
      }
      return Result.ok(subscriptionStatus(db, hostId, id));
    });
  } catch (error) {
    return Result.err(
      internalError('Could not record session notification', error)
    );
  }
};
