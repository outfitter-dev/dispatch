import * as Trails from '@ontrails/core';

import { AcpSessionNotCreatedError } from '../providers/acp-client.js';
import { createIdentityId, normalizeAlias } from '../store/identity/ids.js';
import type { IdentityStore } from '../store/identity/store.js';
import { transactionResult } from '../store/identity/transaction.js';

type AntigravityRequest = Readonly<{
  cwd: string;
  executable: string;
  name: string;
  profile: string;
  stationId: string;
}>;

type Enrollment = AntigravityRequest &
  Readonly<{
    id: string;
    nativeSessionId: string | null;
    state: 'pending' | 'ready' | 'loading';
  }>;

const prepare = (store: IdentityStore) => {
  const db = store.databaseConnection();
  db.run(`CREATE TABLE IF NOT EXISTS antigravity_enrollments (
    station_id TEXT NOT NULL REFERENCES stations(id),
    normalized_name TEXT NOT NULL,
    name TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    cwd TEXT NOT NULL,
    executable TEXT NOT NULL,
    profile TEXT NOT NULL,
    native_session_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'loading')),
    PRIMARY KEY (station_id, normalized_name),
    UNIQUE (profile, native_session_id),
    CHECK ((state = 'pending') = (native_session_id IS NULL))
  ) STRICT`);
  return db;
};

const lookup = (
  db: ReturnType<typeof prepare>,
  stationId: string,
  normalized: string
) =>
  db
    .query<
      Enrollment,
      [string, string]
    >(`SELECT station_id AS stationId, name, id, cwd,
    executable, profile, native_session_id AS nativeSessionId, state FROM antigravity_enrollments
    WHERE station_id = ? AND normalized_name = ?`)
    .get(stationId, normalized);

const conflict = (message: string) =>
  Trails.Result.err(new Trails.ConflictError(message));

export const antigravitySessionOptions = (enrollment: AntigravityRequest) => ({
  args: [
    'acp',
    '--stdio',
    '--sandbox',
    '--disable-telemetry',
    '--include-default-customizations=false',
    '--app-data-dir',
    enrollment.profile,
  ],
  cwd: enrollment.cwd,
  executable: enrollment.executable,
  requireLoad: true,
});

const attachActor = (
  store: IdentityStore,
  enrollment: Enrollment,
  nativeConversationId: string
) =>
  transactionResult(store.databaseConnection(), () => {
    const nativeKey = {
      nativeConversationId,
      profileKey: enrollment.profile,
      provider: 'antigravity' as const,
      stationId: enrollment.stationId,
    };
    const registered = store.registerConversation(
      { ...nativeKey, alias: enrollment.name },
      enrollment.id
    );
    if (registered.isErr()) {
      return registered;
    }
    const bound = store.bindRuntime({
      authority: 'manage',
      conversationId: enrollment.id,
      expectedGeneration: 0,
      nativeKey,
    });
    if (bound.isErr()) {
      return bound;
    }
    if (enrollment.nativeSessionId === null) {
      store
        .databaseConnection()
        .run(
          "UPDATE antigravity_enrollments SET native_session_id = ?, state = 'ready' WHERE id = ? AND state = 'pending'",
          [nativeConversationId, enrollment.id]
        );
    }
    return Trails.Result.ok(bound.value);
  });

export const claimAntigravityDelivery = (
  store: IdentityStore,
  target: {
    actorId: string;
    nativeSessionId: string;
    profile: string;
    stationId: string;
  }
) => {
  const db = prepare(store);
  return db
    .query<Enrollment, [string, string, string, string]>(
      `UPDATE antigravity_enrollments SET state = 'loading'
    WHERE id = ? AND station_id = ? AND profile = ? AND native_session_id = ? AND state = 'ready'
    RETURNING station_id AS stationId, name, id, cwd, executable, profile,
      native_session_id AS nativeSessionId, state`
    )
    .get(
      target.actorId,
      target.stationId,
      target.profile,
      target.nativeSessionId
    );
};

export const releaseAntigravityDelivery = (
  store: IdentityStore,
  id: string
) => {
  store
    .databaseConnection()
    .run(
      "UPDATE antigravity_enrollments SET state = 'ready' WHERE id = ? AND state = 'loading'",
      [id]
    );
};

export const readAntigravity = (
  store: IdentityStore,
  stationId: string,
  name: string
) => {
  const alias = normalizeAlias(name);
  if (alias.isErr()) {
    return alias;
  }
  const db = store.databaseConnection();
  const exists = db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'antigravity_enrollments'"
    )
    .get();
  const row =
    exists === null ? null : lookup(db, stationId, alias.value.normalized);
  return row === null
    ? Trails.Result.err(
        new Trails.NotFoundError('Antigravity enrollment not found')
      )
    : Trails.Result.ok({ ...row, provider: 'antigravity' as const });
};

const claim = (
  db: ReturnType<typeof prepare>,
  request: AntigravityRequest,
  normalized: string
) =>
  db
    .transaction(() => {
      const existing = lookup(db, request.stationId, normalized);
      if (existing === null) {
        const id = createIdentityId('rs');
        db.run(
          `INSERT INTO antigravity_enrollments
        (station_id, normalized_name, name, id, cwd, executable, profile, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            request.stationId,
            normalized,
            request.name,
            id,
            request.cwd,
            request.executable,
            request.profile,
          ]
        );
        return Trails.Result.ok({
          ...request,
          id,
          nativeSessionId: null,
          state: 'pending',
        } satisfies Enrollment);
      }
      if (existing.state !== 'ready') {
        return conflict(
          'Antigravity enrollment is held or in use. Inspect its status before retrying.'
        );
      }
      if (
        existing.cwd !== request.cwd ||
        existing.profile !== request.profile ||
        existing.executable !== request.executable
      ) {
        return conflict(
          'Antigravity enrollment already binds this name to a different workspace, profile, or executable.'
        );
      }
      db.run(
        "UPDATE antigravity_enrollments SET state = 'loading' WHERE id = ?",
        [existing.id]
      );
      return Trails.Result.ok(existing);
    })
    .immediate();

const explanation = (error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  if (/authenticat|not logged in/i.test(message)) {
    return 'Authenticate this profile using agy acp --login --app-data-dir <profile>, then inspect the enrollment status.';
  }
  if (/session loading|protocol version/i.test(message)) {
    return 'Use an agy CLI with ACP v1 and session/load support.';
  }
  return 'Check the configured agy executable and profile, then inspect the enrollment status.';
};

export const launchAntigravity = async (
  store: IdentityStore,
  request: AntigravityRequest,
  connect: (sessionId?: string) => Promise<string>
) => {
  const alias = normalizeAlias(request.name);
  if (alias.isErr()) {
    return alias;
  }
  const db = prepare(store);
  const enrollment = claim(
    db,
    { ...request, name: alias.value.display },
    alias.value.normalized
  );
  if (enrollment.isErr()) {
    return enrollment;
  }
  const prior = enrollment.value;
  try {
    const nativeSessionId = await connect(prior.nativeSessionId ?? undefined);
    if (
      nativeSessionId.length < 1 ||
      (prior.nativeSessionId !== null &&
        nativeSessionId !== prior.nativeSessionId)
    ) {
      return conflict('Antigravity returned an unexpected native session ID.');
    }
    const attached = attachActor(store, prior, nativeSessionId);
    if (attached.isErr()) {
      return attached;
    }
    return Trails.Result.ok({
      ...prior,
      created: prior.nativeSessionId === null,
      nativeSessionId,
      provider: 'antigravity' as const,
      state: 'ready' as const,
    });
  } catch (error) {
    if (
      prior.nativeSessionId === null &&
      error instanceof AcpSessionNotCreatedError
    ) {
      db.run(
        "DELETE FROM antigravity_enrollments WHERE id = ? AND state = 'pending'",
        [prior.id]
      );
    }
    return conflict(
      `Antigravity could not open the session. ${explanation(error)}`
    );
  } finally {
    if (prior.nativeSessionId !== null) {
      releaseAntigravityDelivery(store, prior.id);
    }
  }
};
