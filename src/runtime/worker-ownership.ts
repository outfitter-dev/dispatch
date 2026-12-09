import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { InboxStore } from '../store/inbox/store.js';

export type WorkerOwnershipRecord = Readonly<{
  childConversationId: string;
  createdAt: string;
  outliveParent: boolean;
  parentConversationId: string;
  stationId: string;
}>;

interface OwnershipRow {
  child_conversation_id: string;
  created_at: string;
  outlive_parent: number;
  parent_conversation_id: string;
  station_id: string;
}

const migration = `
CREATE TABLE IF NOT EXISTS managed_worker_ownership (
  child_conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
  parent_conversation_id TEXT NOT NULL REFERENCES conversations(id),
  station_id TEXT NOT NULL REFERENCES stations(id),
  outlive_parent INTEGER NOT NULL DEFAULT 0 CHECK(outlive_parent IN (0, 1)),
  created_at TEXT NOT NULL,
  CHECK(child_conversation_id <> parent_conversation_id)
) STRICT;
CREATE INDEX IF NOT EXISTS managed_worker_ownership_parent
  ON managed_worker_ownership(parent_conversation_id, outlive_parent);
`;

export const migrateWorkerOwnership = (database: Database): void => {
  database.run(migration);
};

const toRecord = (row: OwnershipRow): WorkerOwnershipRecord => ({
  childConversationId: row.child_conversation_id,
  createdAt: row.created_at,
  outliveParent: row.outlive_parent === 1,
  parentConversationId: row.parent_conversation_id,
  stationId: row.station_id,
});

export const recordWorkerOwnership = (
  identity: IdentityStore,
  input: Readonly<{
    childConversationId: string;
    outliveParent: boolean;
    parentConversationId: string;
    stationId: string;
  }>,
  now = new Date().toISOString()
): Trails.Result<WorkerOwnershipRecord, Trails.TrailsError> => {
  if (input.childConversationId === input.parentConversationId) {
    return Trails.Result.err(
      new Trails.ValidationError('A worker cannot be its own parent')
    );
  }
  try {
    const database = identity.databaseConnection();
    migrateWorkerOwnership(database);
    const parent = identity.getConversation(input.parentConversationId);
    if (parent.isErr()) {
      return parent;
    }
    const child = identity.getConversation(input.childConversationId);
    if (child.isErr()) {
      return child;
    }
    database.run(
      `INSERT INTO managed_worker_ownership (
        child_conversation_id, parent_conversation_id, station_id, outlive_parent, created_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(child_conversation_id) DO UPDATE SET
        parent_conversation_id = excluded.parent_conversation_id,
        outlive_parent = excluded.outlive_parent`,
      [
        input.childConversationId,
        input.parentConversationId,
        input.stationId,
        input.outliveParent ? 1 : 0,
        now,
      ]
    );
    const saved = database
      .query<OwnershipRow, [string]>(
        'SELECT * FROM managed_worker_ownership WHERE child_conversation_id = ?'
      )
      .get(input.childConversationId);
    if (saved === null) {
      return Trails.Result.err(
        new Trails.InternalError('Could not read saved worker ownership record')
      );
    }
    return Trails.Result.ok(toRecord(saved));
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not persist worker parent/child ownership', error)
    );
  }
};

export const getWorkerOwnership = (
  identity: IdentityStore,
  childConversationId: string
): WorkerOwnershipRecord | null => {
  const database = identity.databaseConnection();
  migrateWorkerOwnership(database);
  const row = database
    .query<OwnershipRow, [string]>(
      'SELECT * FROM managed_worker_ownership WHERE child_conversation_id = ?'
    )
    .get(childConversationId);
  return row === null ? null : toRecord(row);
};

export const listChildWorkers = (
  identity: IdentityStore,
  parentConversationId: string
): readonly WorkerOwnershipRecord[] => {
  const database = identity.databaseConnection();
  migrateWorkerOwnership(database);
  return database
    .query<OwnershipRow, [string]>(
      `SELECT * FROM managed_worker_ownership
       WHERE parent_conversation_id = ?
       ORDER BY created_at, child_conversation_id`
    )
    .all(parentConversationId)
    .map(toRecord);
};

export const listChildrenToTeardown = (
  identity: IdentityStore,
  parentConversationId: string
): readonly WorkerOwnershipRecord[] =>
  listChildWorkers(identity, parentConversationId).filter(
    (child) => !child.outliveParent
  );

export type ChildTransitionKind = 'blocked' | 'exited';

export const notifyParentOfChildTransition = (
  identity: IdentityStore,
  inbox: InboxStore,
  input: Readonly<{
    childConversationId: string;
    detail?: string;
    eventId: string;
    kind: ChildTransitionKind;
  }>
): Trails.Result<
  { notified: boolean; messageId: string | null },
  Trails.TrailsError
> => {
  const ownership = getWorkerOwnership(identity, input.childConversationId);
  if (ownership === null) {
    return Trails.Result.ok({ messageId: null, notified: false });
  }
  const summary =
    input.kind === 'blocked'
      ? `Child worker ${input.childConversationId} is blocked and waiting for attention.`
      : `Child worker ${input.childConversationId} has exited.`;
  const body =
    input.detail && input.detail.trim().length > 0
      ? `${summary}\n${input.detail.trim()}`
      : summary;
  const sent = inbox.send({
    activation: 'inbox_only',
    body,
    idempotencyKey: `child-notice:${input.childConversationId}:${input.kind}:${input.eventId}`,
    recipientReference: ownership.parentConversationId,
    senderActorId: input.childConversationId,
    stationId: ownership.stationId,
  });
  if (sent.isErr()) {
    return Trails.Result.err(sent.error);
  }
  return Trails.Result.ok({ messageId: sent.value.id, notified: true });
};
