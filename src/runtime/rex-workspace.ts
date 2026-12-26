import type { Database } from 'bun:sqlite';

import { ConflictError, Result } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';

type RexSession = Readonly<{ id: string; label: string }>;
/** Both IDs are null while the session has no window that Dispatch opened. */
type Starter = Readonly<
  | { starterBlockId: string; starterWindowId: string }
  | { starterBlockId: null; starterWindowId: null }
>;
type CreatedSession = Starter & Readonly<{ id: string }>;

export type RexWorkspaceClient = Readonly<{
  create: (label: string, expectedInstance: string) => CreatedSession | null;
  instance: () => string;
  sessions: () => readonly RexSession[];
}>;

export type WorkspaceRequest = Readonly<{
  name: string;
  server: string;
  /** Defaults to the recorded label, then to `dispatch`. */
  sessionLabel?: string;
}>;

type WorkspaceIdentity = Readonly<{
  hostId: string;
  server: string;
  instanceId: string;
  sessionLabel: string;
}>;

type StarterReceipt = Starter & Readonly<{ sessionId: string }>;

type RecordedWorkspace = WorkspaceIdentity & StarterReceipt;

type Workspace =
  | RecordedWorkspace
  | (WorkspaceIdentity &
      Readonly<{
        sessionId: null;
        starterBlockId: null;
        starterWindowId: null;
      }>);

export type OwnedWorkspace = WorkspaceIdentity &
  StarterReceipt &
  Readonly<{
    created: boolean;
  }>;

const workspaceColumns = `host_id AS hostId, server, instance_id AS instanceId,
  session_label AS sessionLabel, session_id AS sessionId,
  starter_block_id AS starterBlockId, starter_window_id AS starterWindowId`;

const createTable = (name: string): string => `
CREATE TABLE IF NOT EXISTS ${name} (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id),
  server TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  session_label TEXT NOT NULL,
  session_id TEXT,
  starter_block_id TEXT,
  starter_window_id TEXT,
  CHECK ((starter_block_id IS NULL) = (starter_window_id IS NULL)
    AND (session_id IS NOT NULL OR starter_block_id IS NULL)),
  UNIQUE(instance_id, session_label),
  UNIQUE(instance_id, session_id)
) STRICT;
`;

const requiresStarter = (database: Database): boolean =>
  database
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_workspaces'"
    )
    .get()
    ?.sql.includes('session_id IS NOT NULL AND starter_block_id IS NOT NULL') ??
  false;

const migrateWorkspaces = (database: Database): void => {
  database.run(createTable('managed_rex_workspaces'));
  if (!requiresStarter(database)) {
    return;
  }
  // SQLite cannot change a CHECK in place. Earlier versions required a starter
  // window, so copy their rows into a table that also accepts none.
  database
    .transaction(() => {
      if (!requiresStarter(database)) {
        return;
      }
      const columns = `host_id, server, instance_id, session_label, session_id,
        starter_block_id, starter_window_id`;
      database.run(createTable('managed_rex_workspaces_next'));
      database.run(
        `INSERT INTO managed_rex_workspaces_next (${columns})
         SELECT ${columns} FROM managed_rex_workspaces`
      );
      database.run('DROP TABLE managed_rex_workspaces');
      database.run(
        'ALTER TABLE managed_rex_workspaces_next RENAME TO managed_rex_workspaces'
      );
    })
    .immediate();
};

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
    migrateWorkspaces(database);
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

/** Finds the workspace whose recorded session has this ID, on any host. */
export const findRexWorkspaceBySession = (
  store: IdentityStore,
  sessionId: string
): OwnedWorkspace | null => {
  const database = store.databaseConnection();
  migrateWorkspaces(database);
  const row = database
    .query<{ hostId: string }, [string]>(
      'SELECT host_id AS hostId FROM managed_rex_workspaces WHERE session_id = ?'
    )
    .get(sessionId);
  const owned = row === null ? null : getOwnedRexWorkspace(store, row.hostId);
  return owned?.isOk() ? owned.value : null;
};

/** Records the first window that Dispatch opened in a session that had none. */
export const recordWorkspaceStarter = (
  store: IdentityStore,
  workspace: OwnedWorkspace,
  starter: Readonly<{ blockId: string; windowId: string }>
): void => {
  store.databaseConnection().run(
    `UPDATE managed_rex_workspaces SET starter_block_id = ?, starter_window_id = ?
     WHERE host_id = ? AND instance_id = ? AND session_id = ?
       AND starter_block_id IS ?`,
    [
      starter.blockId,
      starter.windowId,
      workspace.hostId,
      workspace.instanceId,
      workspace.sessionId,
      workspace.starterBlockId,
    ]
  );
};

/** Returns the recorded workspace while its exact session is still live. */
const verifyRecorded = (
  recorded: RecordedWorkspace,
  request: Readonly<{ server: string; sessionLabel: string }>,
  instanceId: string,
  sessions: readonly RexSession[],
  rex: RexWorkspaceClient
): Result<OwnedWorkspace, TrailsError> => {
  const { server, sessionLabel } = request;
  if (recorded.server === server && recorded.sessionLabel !== sessionLabel) {
    return hold(
      `This host already owns the Rex session "${recorded.sessionLabel}". Close that session before using the label "${sessionLabel}".`
    );
  }
  if (
    recorded.server !== server ||
    recorded.instanceId !== instanceId ||
    !sessionIsExact(sessions, recorded.sessionId, sessionLabel) ||
    rex.instance() !== instanceId
  ) {
    return hold(
      'The recorded Rex workspace no longer matches the live server and session.'
    );
  }
  return Result.ok({ ...recorded, created: false });
};

/**
 * Claims the workspace before Rex is called. A concurrent invocation or a lost
 * create response must never create another session. The record of a closed
 * session becomes the claim for its replacement.
 */
const claimWorkspace = (
  database: Database,
  claim: WorkspaceIdentity,
  closedSessionId: string | null
): boolean => {
  const { hostId, instanceId, server, sessionLabel } = claim;
  const { changes } =
    closedSessionId === null
      ? database.run(
          `INSERT INTO managed_rex_workspaces (host_id, server, instance_id, session_label)
           VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          [hostId, server, instanceId, sessionLabel]
        )
      : database.run(
          `UPDATE OR IGNORE managed_rex_workspaces
           SET session_id = NULL, starter_block_id = NULL, starter_window_id = NULL,
               session_label = ?
           WHERE host_id = ? AND instance_id = ? AND session_id = ?`,
          [sessionLabel, hostId, instanceId, closedSessionId]
        );
  return changes === 1;
};

const createClaimedSession = (
  database: Database,
  claim: WorkspaceIdentity,
  rex: RexWorkspaceClient
): Result<OwnedWorkspace, TrailsError> => {
  const { hostId, instanceId, sessionLabel } = claim;
  try {
    const session = rex.create(sessionLabel, instanceId);
    if (session === null) {
      // Rex confirmed that it skipped the mutation. Only this outcome permits a retry.
      database.run(
        `DELETE FROM managed_rex_workspaces
         WHERE host_id = ? AND instance_id = ? AND session_id IS NULL`,
        [hostId, instanceId]
      );
      return hold('The Rex server instance changed before workspace creation.');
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
    const { id: sessionId, ...starter } = session;
    return Result.ok({
      ...starter,
      created: true,
      ...claim,
      sessionId,
    });
  } catch {
    return hold(
      'Rex workspace creation is unresolved. Reconcile the original attempt before retrying.'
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
    migrateWorkspaces(database);
    const recorded = readWorkspace(database, hostId);
    if (recorded?.sessionId === null) {
      return hold(
        'Rex workspace creation is unresolved. Reconcile the original attempt before retrying.'
      );
    }
    const instanceId = rex.instance();
    const { server } = request;
    const sessionLabel =
      request.sessionLabel ?? recorded?.sessionLabel ?? 'dispatch';
    const sessions = rex.sessions();
    // Only the same server instance can prove that the session was closed.
    const closed =
      recorded?.server === server &&
      recorded.instanceId === instanceId &&
      !sessions.some((session) => session.id === recorded.sessionId);
    if (recorded !== null && !closed) {
      return verifyRecorded(
        recorded,
        { server, sessionLabel },
        instanceId,
        sessions,
        rex
      );
    }
    if (sessions.some((session) => session.label === sessionLabel)) {
      return hold(
        'A Rex session with this label already exists without this host’s ownership record.'
      );
    }
    if (rex.instance() !== instanceId) {
      return hold('The Rex server instance changed before workspace creation.');
    }
    const claim = { hostId, instanceId, server, sessionLabel };
    if (!claimWorkspace(database, claim, recorded?.sessionId ?? null)) {
      return hold(
        'Another Dispatch invocation already reserved this Rex workspace.'
      );
    }
    return createClaimedSession(database, claim, rex);
  } catch (error) {
    return Result.err(
      internalError('Could not inspect the local Rex workspace', error)
    );
  }
};
