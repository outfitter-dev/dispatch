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
  hostId: string;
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

const workspaceColumns = `host_id AS hostId, server, instance_id AS instanceId,
  session_label AS sessionLabel, session_id AS sessionId,
  starter_block_id AS starterBlockId, starter_window_id AS starterWindowId`;

const migration = `
CREATE TABLE IF NOT EXISTS managed_rex_workspaces (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id),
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

const readWorkspace = (database: Database, hostId: string) =>
  database
    .query<Workspace, [string]>(
      `SELECT ${workspaceColumns} FROM managed_rex_workspaces WHERE host_id = ?`
    )
    .get(hostId);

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
  hostId: string
): Result<OwnedWorkspace, TrailsError> => {
  try {
    const database = store.databaseConnection();
    database.run(migration);
    const workspace = readWorkspace(database, hostId);
    if (workspace === null || workspace.sessionId === null) {
      return hold('The host has no verified Rex workspace');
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
    const host = store.ensureHost({ name: request.name });
    if (host.isErr()) {
      return host;
    }
    const hostId = host.value.id;
    const database = store.databaseConnection();
    database.run(migration);
    const pending = readWorkspace(database, hostId);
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
        'A Rex session with this label already exists without this host’s ownership record.'
      );
    }

    if (rex.instance() !== instanceId) {
      return hold('The Rex server instance changed before workspace creation.');
    }
    // Persist the claim before calling Rex. A concurrent
    // invocation or a lost create response must never create another session.
    const claim = database.run(
      `INSERT INTO managed_rex_workspaces (host_id, server, instance_id, session_label)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [hostId, server, instanceId, sessionLabel]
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
           WHERE host_id = ? AND instance_id = ? AND session_id IS NULL`,
          [hostId, instanceId]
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
         WHERE host_id = ? AND session_id IS NULL`,
        [session.id, session.starterBlockId, session.starterWindowId, hostId]
      );
      if (finalized.changes !== 1) {
        return hold(
          'Rex workspace ownership could not be finalized. Reconcile the original attempt before retrying.'
        );
      }
      return Result.ok({
        created: true,
        hostId,
        instanceId,
        server,
        sessionId: session.id,
        sessionLabel,
        starterBlockId: session.starterBlockId,
        starterWindowId: session.starterWindowId,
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
