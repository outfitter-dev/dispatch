import type { Database } from 'bun:sqlite';

import { ConflictError, Result } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';

type RexSession = Readonly<{ id: string; label: string }>;
type CreatedSession = Readonly<{
  id: string;
  starterBlockId: string;
  starterWindowId: string;
}>;

export type RexWorkspaceClient = Readonly<{
  create: (label: string, expectedInstance: string) => CreatedSession | null;
  instance: () => string;
  sessions: () => readonly RexSession[];
}>;

export type WorkspaceRequest = Readonly<{
  name: string;
  server: string;
  sessionLabel: string;
}>;

type WorkspaceIdentity = Readonly<{
  stationId: string;
  server: string;
  instanceId: string;
  sessionLabel: string;
}>;

type StarterReceipt = Readonly<{
  sessionId: string;
  starterBlockId: string;
  starterWindowId: string;
}>;

type Workspace = WorkspaceIdentity &
  (
    | StarterReceipt
    | Readonly<{
        sessionId: null;
        starterBlockId: null;
        starterWindowId: null;
      }>
  );

export type OwnedWorkspace = WorkspaceIdentity &
  StarterReceipt &
  Readonly<{
    created: boolean;
  }>;

const workspaceColumns = `station_id AS stationId, server, instance_id AS instanceId,
  session_label AS sessionLabel, session_id AS sessionId,
  starter_block_id AS starterBlockId, starter_window_id AS starterWindowId`;

const migration = `
CREATE TABLE IF NOT EXISTS managed_rex_workspaces (
  station_id TEXT PRIMARY KEY REFERENCES stations(id),
  server TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  session_label TEXT NOT NULL,
  session_id TEXT,
  starter_block_id TEXT,
  starter_window_id TEXT,
  CHECK ((session_id IS NULL AND starter_block_id IS NULL AND starter_window_id IS NULL)
    OR (session_id IS NOT NULL AND starter_block_id IS NOT NULL AND starter_window_id IS NOT NULL)),
  UNIQUE(instance_id, session_label),
  UNIQUE(instance_id, session_id)
) STRICT;
`;

const readWorkspace = (database: Database, stationId: string) =>
  database
    .query<Workspace, [string]>(
      `SELECT ${workspaceColumns} FROM managed_rex_workspaces WHERE station_id = ?`
    )
    .get(stationId);

const sessionIsExact = (
  sessions: readonly RexSession[],
  id: string,
  label: string
): boolean => {
  const matches = sessions.filter((session) => session.label === label);
  return matches.length === 1 && matches[0]?.id === id;
};

const hold = (message: string) => Result.err(new ConflictError(message));

export const getOwnedRexWorkspace = (
  store: IdentityStore,
  stationId: string
): Result<OwnedWorkspace, TrailsError> => {
  try {
    const database = store.databaseConnection();
    database.run(migration);
    const workspace = readWorkspace(database, stationId);
    if (workspace === null || workspace.sessionId === null) {
      return hold('The station has no verified Rex workspace');
    }
    return Result.ok({ ...workspace, created: false });
  } catch (error) {
    return Result.err(
      internalError('Could not read the owned Rex workspace', error)
    );
  }
};

export const ensureRexWorkspace = (
  store: IdentityStore,
  request: WorkspaceRequest,
  rex: RexWorkspaceClient
): Result<OwnedWorkspace, TrailsError> => {
  try {
    const station = store.ensureStation({ name: request.name });
    if (station.isErr()) {
      return station;
    }
    const stationId = station.value.id;
    const database = store.databaseConnection();
    database.run(migration);
    const pending = readWorkspace(database, stationId);
    if (pending?.sessionId === null) {
      return hold(
        'Rex workspace creation is unresolved. Reconcile the original attempt before retrying.'
      );
    }
    const instanceId = rex.instance();
    const { server, sessionLabel } = request;
    const current = rex.sessions();
    if (pending !== null) {
      if (
        pending.server !== server ||
        pending.instanceId !== instanceId ||
        pending.sessionLabel !== sessionLabel ||
        !sessionIsExact(current, pending.sessionId, sessionLabel) ||
        rex.instance() !== instanceId
      ) {
        return hold(
          'The recorded Rex workspace no longer matches the live server and session.'
        );
      }
      return Result.ok({
        ...pending,
        created: false,
      });
    }
    if (current.some((session) => session.label === sessionLabel)) {
      return hold(
        'A Rex session with this label already exists without this station’s ownership record.'
      );
    }

    if (rex.instance() !== instanceId) {
      return hold('The Rex server instance changed before workspace creation.');
    }
    // Persist the claim before calling Rex. A concurrent
    // invocation or a lost create response must never create another session.
    const claim = database.run(
      `INSERT INTO managed_rex_workspaces (station_id, server, instance_id, session_label)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [stationId, server, instanceId, sessionLabel]
    );
    if (claim.changes === 0) {
      return hold(
        'Another Dispatch invocation already reserved this Rex workspace.'
      );
    }
    try {
      const session = rex.create(sessionLabel, instanceId);
      if (session === null) {
        // Rex confirmed that it skipped the mutation. Only this outcome permits a retry.
        database.run(
          `DELETE FROM managed_rex_workspaces
           WHERE station_id = ? AND instance_id = ? AND session_id IS NULL`,
          [stationId, instanceId]
        );
        return hold(
          'The Rex server instance changed before workspace creation.'
        );
      }
      if (
        !sessionIsExact(rex.sessions(), session.id, sessionLabel) ||
        rex.instance() !== instanceId
      ) {
        return hold(
          'Could not verify the created Rex session. The creation is held for reconciliation.'
        );
      }
      const finalized = database.run(
        `UPDATE managed_rex_workspaces
         SET session_id = ?, starter_block_id = ?, starter_window_id = ?
         WHERE station_id = ? AND session_id IS NULL`,
        [session.id, session.starterBlockId, session.starterWindowId, stationId]
      );
      if (finalized.changes !== 1) {
        return hold(
          'Rex workspace ownership could not be finalized. Reconcile the original attempt before retrying.'
        );
      }
      return Result.ok({
        created: true,
        instanceId,
        server,
        sessionId: session.id,
        sessionLabel,
        starterBlockId: session.starterBlockId,
        starterWindowId: session.starterWindowId,
        stationId,
      });
    } catch {
      return hold(
        'Rex workspace creation is unresolved. Reconcile the original attempt before retrying.'
      );
    }
  } catch (error) {
    return Result.err(
      internalError('Could not inspect the local Rex workspace', error)
    );
  }
};
