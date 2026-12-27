import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';

import { authorizeAgent, registerAgent } from '../admin/store.js';
import { normalizeOperatorReference } from '../admin/validation.js';
import { readProviderSessionEnv } from '../hooks/environment.js';
import { internalError } from '../store/identity/errors.js';
import { normalizeLegacyStationIntentJson } from '../store/identity/host-migration.js';
import { normalizeAlias } from '../store/identity/ids.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { RexLaunchPlacement, RexLaunchReceipt } from './managed-launch.js';
import { migrateManagedLaunches } from './managed-launch-schema.js';
import type { OwnedWorkspace } from './rex-workspace.js';
import { recordWorkerOwnership } from './worker-ownership.js';

export const DEFAULT_READINESS_TIMEOUT_MS = 30_000;
export const DEFAULT_ONESHOT_WAIT_MS = 15_000;

export type CodexStartMode = 'interactive' | 'oneshot';

export type CodexStartRequest = Readonly<{
  alias?: string;
  /** Codex options of the worker's role, before the ones Dispatch adds. */
  codexArgs?: readonly string[];
  confirm: boolean;
  cwd: string;
  idempotencyKey: string;
  initialPrompt?: string;
  mode?: CodexStartMode;
  oneshotArtifactDir?: string;
  oneshotWaitMs?: number;
  operatorReference: string;
  outliveParent?: boolean;
  parentConversationId?: string;
  placement?: RexLaunchPlacement;
  readinessTimeoutMs?: number;
  hostId: string;
  workspace: OwnedWorkspace;
}>;

export type CodexReadinessSignal = Readonly<{
  initialPromptSubmittedAt?: string;
  nativeSessionId: string;
  source: 'hook_session_start' | 'osc_7501_and_resume' | 'resume_record';
  transcriptPath?: string | null;
}>;

export type CodexStartReceipt = Readonly<{
  alias: string | null;
  artifactPath: string | null;
  blockId: string;
  canonicalConversationId: string | null;
  created: boolean;
  cwd: string;
  firstMessageSent: boolean;
  generation: number | null;
  launchToken: string;
  layerId: string | null;
  mode: CodexStartMode;
  nativeSessionId: string | null;
  outliveParent: boolean;
  parentConversationId: string | null;
  placement: RexLaunchPlacement;
  processGeneration: string | null;
  processPid: number | null;
  readiness: 'ready' | 'timed_out';
  hostId: string;
  windowId: string | null;
}>;

export type CodexStartClient = Readonly<{
  closeBlock?: (blockId: string) => void;
  deliverPrompt?: (input: {
    canonicalConversationId: string;
    nativeSessionId: string;
    parentConversationId?: string;
    prompt: string;
    hostId: string;
  }) => Promise<boolean>;
  readOneshotOutput?: (input: {
    blockId: string;
    canonicalConversationId: string;
    nativeSessionId: string;
    sinceIso?: string;
    transcriptPath: string | null;
    waitMs: number;
  }) => Promise<string | null>;
  spawnColdCodex: (input: {
    codexArgs?: readonly string[];
    cwd: string;
    idempotencyKey: string;
    launchToken: string;
    mode: CodexStartMode;
    placement: RexLaunchPlacement;
    hostId: string;
    workspace: OwnedWorkspace;
  }) => RexLaunchReceipt | null;
  waitForReadiness: (input: {
    blockId: string;
    cwd: string;
    initialPrompt?: string;
    launchToken: string;
    onInitialPromptSubmitted?: (submittedAt: string) => void;
    processPid: number;
    timeoutMs: number;
    workspace: OwnedWorkspace;
  }) => Promise<CodexReadinessSignal | null>;
}>;

interface StartRow {
  artifact_path: string | null;
  block_id: string | null;
  canonical_conversation_id: string | null;
  first_message_sent: number;
  generation: number | null;
  idempotency_key: string;
  intent: string;
  launch_token: string;
  layer_id: string | null;
  mode: CodexStartMode;
  native_session_id: string | null;
  outlive_parent: number;
  parent_conversation_id: string | null;
  placement: RexLaunchPlacement;
  process_generation: string | null;
  process_pid: number | null;
  readiness: 'pending' | 'ready' | 'timed_out';
  host_id: string;
  window_id: string | null;
}

const startsMigration = `
CREATE TABLE IF NOT EXISTS managed_codex_starts (
  host_id TEXT NOT NULL REFERENCES hosts(id),
  idempotency_key TEXT NOT NULL,
  launch_token TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK(mode IN ('interactive', 'oneshot')),
  placement TEXT NOT NULL CHECK(placement IN ('detached', 'float', 'window')),
  intent TEXT NOT NULL,
  block_id TEXT,
  window_id TEXT,
  layer_id TEXT,
  process_pid INTEGER,
  process_generation TEXT,
  native_session_id TEXT,
  canonical_conversation_id TEXT REFERENCES conversations(id),
  generation INTEGER,
  readiness TEXT NOT NULL DEFAULT 'pending' CHECK(readiness IN ('pending', 'ready', 'timed_out')),
  first_message_sent INTEGER NOT NULL DEFAULT 0 CHECK(first_message_sent IN (0, 1)),
  parent_conversation_id TEXT REFERENCES conversations(id),
  outlive_parent INTEGER NOT NULL DEFAULT 0 CHECK(outlive_parent IN (0, 1)),
  artifact_path TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(host_id, idempotency_key)
) STRICT;
`;

export const migrateCodexStarts = (database: Database): void => {
  database.run(startsMigration);
  const columns = database
    .query<{ name: string }, []>('PRAGMA table_info(managed_codex_starts)')
    .all();
  if (!columns.some(({ name }) => name === 'resumed_generation')) {
    database.run(
      'ALTER TABLE managed_codex_starts ADD COLUMN resumed_generation INTEGER CHECK(resumed_generation > 0)'
    );
  }
};

/**
 * Lets the launch token of a resumed worker act for its new generation. The
 * receipt of the start keeps the generation that it started.
 */
export const moveLaunchToken = (
  database: Database,
  input: Readonly<{
    canonicalConversationId: string;
    generation: number;
    launchToken: string;
  }>
): void => {
  migrateCodexStarts(database);
  database.run(
    `UPDATE managed_codex_starts SET resumed_generation = ?
     WHERE launch_token = ? AND canonical_conversation_id = ?`,
    [input.generation, input.launchToken, input.canonicalConversationId]
  );
};

export type ResolvedLaunchActor = Readonly<{
  actorId: string;
  generation: number;
  nativeConversationId: string;
  profileKey: 'default';
  provider: 'codex';
}>;

export const resolveActorByLaunchToken = (
  identity: IdentityStore,
  launchToken: string
): ResolvedLaunchActor | null => {
  const database = identity.databaseConnection();
  migrateCodexStarts(database);
  const row = database
    .query<
      {
        canonical_conversation_id: string | null;
        generation: number | null;
        native_session_id: string | null;
      },
      [string]
    >(
      `SELECT canonical_conversation_id, native_session_id,
              COALESCE(resumed_generation, generation) AS generation
       FROM managed_codex_starts
       WHERE launch_token = ? AND readiness = 'ready'`
    )
    .get(launchToken);
  if (
    row === null ||
    row.canonical_conversation_id === null ||
    row.generation === null ||
    row.native_session_id === null
  ) {
    return null;
  }
  return {
    actorId: row.canonical_conversation_id,
    generation: row.generation,
    nativeConversationId: row.native_session_id,
    profileKey: 'default',
    provider: 'codex',
  };
};

const defaultArtifactDirectory = (
  env: Readonly<Record<string, string | undefined>> = process.env
): string => {
  const xdgState = env.XDG_STATE_HOME?.trim();
  const base =
    xdgState && xdgState.startsWith('/')
      ? xdgState
      : join(homedir(), '.local', 'state');
  return join(base, 'dispatch-next', 'artifacts');
};

const persistOneshotArtifact = (
  directory: string,
  conversationId: string,
  content: string
): string => {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  chmodSync(directory, 0o700);
  const safeId = conversationId.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
  const filePath = join(directory, `${safeId}.md`);
  writeFileSync(filePath, `${content.trim()}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
};

/** The worker's name, or null when it has none or another agent took it. */
const heldAlias = (
  identity: IdentityStore,
  request: CodexStartRequest,
  conversationId: string | null
): string | null => {
  if (request.alias === undefined || conversationId === null) {
    return null;
  }
  const alias = normalizeAlias(request.alias);
  const holder = identity.resolveConversation({
    hostId: request.hostId,
    provider: 'codex',
    reference: request.alias,
  });
  return alias.isOk() && holder.isOk() && holder.value.id === conversationId
    ? alias.value.display
    : null;
};

/** Refuses a name that cannot be given before there is a worker to give it. */
const checkAlias = (
  identity: IdentityStore,
  request: CodexStartRequest
): Trails.Result<void, Trails.TrailsError> => {
  if (request.alias === undefined) {
    return Trails.Result.ok();
  }
  const alias = normalizeAlias(request.alias);
  if (alias.isErr()) {
    return alias;
  }
  const holder = identity.resolveConversation({
    hostId: request.hostId,
    provider: 'codex',
    reference: request.alias,
  });
  if (holder.isOk()) {
    return Trails.Result.err(
      new Trails.AlreadyExistsError(
        `The name ${request.alias} belongs to ${holder.value.id}. An agent keeps its name for good, also when it is archived, so choose another one`
      )
    );
  }
  return holder.error instanceof Trails.NotFoundError
    ? Trails.Result.ok()
    : holder;
};

const rowToReceipt = (
  row: StartRow,
  input: Readonly<{ alias: string | null; cwd: string; created: boolean }>
): CodexStartReceipt => ({
  alias: input.alias,
  artifactPath: row.artifact_path,
  blockId: row.block_id ?? '',
  canonicalConversationId: row.canonical_conversation_id,
  created: input.created,
  cwd: input.cwd,
  firstMessageSent: row.first_message_sent === 1,
  generation: row.generation,
  hostId: row.host_id,
  launchToken: row.launch_token,
  layerId: row.layer_id,
  mode: row.mode,
  nativeSessionId: row.native_session_id,
  outliveParent: row.outlive_parent === 1,
  parentConversationId: row.parent_conversation_id,
  placement: row.placement,
  processGeneration: row.process_generation,
  processPid: row.process_pid,
  readiness: row.readiness === 'ready' ? 'ready' : 'timed_out',
  windowId: row.window_id,
});

const validateStartRequest = (
  request: CodexStartRequest
): Trails.Result<string, Trails.TrailsError> => {
  if (
    !request.confirm ||
    !request.cwd.startsWith('/') ||
    request.cwd.includes('\0') ||
    request.idempotencyKey.trim().length === 0 ||
    request.idempotencyKey.length > 256
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'A confirmed Codex start requires an absolute cwd and non-empty idempotencyKey'
      )
    );
  }
  if (request.workspace.hostId !== request.hostId) {
    return Trails.Result.err(
      new Trails.ConflictError(
        'Workspace does not belong to the requested host'
      )
    );
  }
  return normalizeOperatorReference(request.operatorReference);
};

const registerAndAuthorizeReadyCodex = (
  identity: IdentityStore,
  input: Readonly<{
    operatorReference: string;
    outliveParent: boolean;
    placement: RexLaunchPlacement;
    readiness: CodexReadinessSignal;
    request: CodexStartRequest;
    spawned: RexLaunchReceipt;
  }>
): Trails.Result<
  Readonly<{ canonicalConversationId: string; generation: number }>,
  Trails.TrailsError
> => {
  const {
    operatorReference,
    outliveParent,
    placement,
    readiness,
    request,
    spawned,
  } = input;
  const registered = registerAgent(identity, {
    hostId: request.hostId,
    nativeSessionId: readiness.nativeSessionId,
    profileKey: 'default',
    provider: 'codex',
  });
  if (registered.isErr()) {
    return registered;
  }
  const currentBinding = identity.currentBinding(
    registered.value.canonicalConversationId
  );
  if (currentBinding.isErr()) {
    return currentBinding;
  }
  const authorized = authorizeAgent(identity, {
    canonicalConversationId: registered.value.canonicalConversationId,
    confirm: true,
    expectedGeneration: currentBinding.value?.generation ?? 0,
    hostId: request.hostId,
    ...(spawned.cliVersion === undefined
      ? {}
      : { launchedCliVersion: spawned.cliVersion }),
    nativeSessionId: readiness.nativeSessionId,
    operatorReference,
    processPid: spawned.processPid,
    profileKey: 'default',
    provider: 'codex',
    rexBlockId: spawned.blockId,
    rexInstanceId: request.workspace.instanceId,
    rexServer: request.workspace.server,
    rexSessionId: request.workspace.sessionId,
  });
  if (authorized.isErr()) {
    return authorized;
  }
  const { generation } = authorized.value.binding;
  const { canonicalConversationId } = registered.value;
  const database = identity.databaseConnection();
  const managedLaunchKey = `cold-start:${request.idempotencyKey}`;

  const colliding = database
    .query<{ conversation_id: string; generation: number }, [string, string]>(
      `SELECT conversation_id, generation FROM managed_rex_launches
       WHERE host_id = ? AND idempotency_key = ?`
    )
    .get(request.hostId, managedLaunchKey);
  if (
    colliding !== null &&
    (colliding.conversation_id !== canonicalConversationId ||
      colliding.generation !== generation)
  ) {
    return Trails.Result.err(
      new Trails.ConflictError(
        `Managed launch key ${managedLaunchKey} already belongs to another conversation or generation`
      )
    );
  }

  database.run(
    `INSERT INTO managed_rex_launches (
      host_id, idempotency_key, conversation_id, generation, intent, receipt, state
    ) VALUES (?, ?, ?, ?, ?, ?, 'ready')
    ON CONFLICT(host_id, idempotency_key) DO NOTHING`,
    [
      request.hostId,
      managedLaunchKey,
      canonicalConversationId,
      generation,
      JSON.stringify({
        operatorReference,
        target: {
          canonicalConversationId,
          cwd: request.cwd,
          generation,
          hostId: request.hostId,
          launchKind: 'cold_start',
          nativeSessionId: readiness.nativeSessionId,
          placement,
          profileKey: 'default',
          provider: 'codex',
          workspace: {
            hostId: request.workspace.hostId,
            instanceId: request.workspace.instanceId,
            server: request.workspace.server,
            sessionId: request.workspace.sessionId,
            sessionLabel: request.workspace.sessionLabel,
            starterBlockId: request.workspace.starterBlockId,
            starterWindowId: request.workspace.starterWindowId,
          },
        },
      }),
      JSON.stringify(spawned),
    ]
  );

  if (request.parentConversationId !== undefined) {
    const owned = recordWorkerOwnership(identity, {
      childConversationId: canonicalConversationId,
      hostId: request.hostId,
      outliveParent,
      parentConversationId: request.parentConversationId,
    });
    if (owned.isErr()) {
      return owned;
    }
  }
  return Trails.Result.ok({ canonicalConversationId, generation });
};

const finishOneshotStart = async (
  database: Database,
  client: CodexStartClient,
  input: Readonly<{
    canonicalConversationId: string;
    env: Readonly<Record<string, string | undefined>>;
    generation: number;
    readiness: CodexReadinessSignal;
    request: CodexStartRequest;
    spawned: RexLaunchReceipt;
  }>
): Promise<string | null> => {
  const {
    canonicalConversationId,
    env,
    generation,
    readiness,
    request,
    spawned,
  } = input;
  const waitMs = request.oneshotWaitMs ?? DEFAULT_ONESHOT_WAIT_MS;
  const output = client.readOneshotOutput
    ? await client.readOneshotOutput({
        blockId: spawned.blockId,
        canonicalConversationId,
        nativeSessionId: readiness.nativeSessionId,
        ...(readiness.initialPromptSubmittedAt === undefined
          ? {}
          : { sinceIso: readiness.initialPromptSubmittedAt }),
        transcriptPath: readiness.transcriptPath ?? null,
        waitMs,
      })
    : null;
  if (output === null) {
    // Wait expired without completion evidence: leave the worker inspectable
    // instead of prematurely destroying an unanswered run.
    return null;
  }
  const artifactDir =
    request.oneshotArtifactDir ?? defaultArtifactDirectory(env);
  const artifactPath = persistOneshotArtifact(
    artifactDir,
    canonicalConversationId,
    output
  );
  client.closeBlock?.(spawned.blockId);
  database.run(
    `UPDATE managed_rex_launches SET state = 'closed'
     WHERE host_id = ? AND idempotency_key = ?
       AND conversation_id = ? AND generation = ?`,
    [
      request.hostId,
      `cold-start:${request.idempotencyKey}`,
      canonicalConversationId,
      generation,
    ]
  );
  return artifactPath;
};

const reserveOrReplayColdStart = (
  identity: IdentityStore,
  input: Readonly<{
    detectedEnvProvider: string | null;
    mode: CodexStartMode;
    operatorReference: string;
    outliveParent: boolean;
    placement: RexLaunchPlacement;
    request: CodexStartRequest;
  }>
): Trails.Result<
  | Readonly<{ kind: 'replayed'; receipt: CodexStartReceipt }>
  | Readonly<{ kind: 'reserved'; launchToken: string }>,
  Trails.TrailsError
> => {
  const {
    detectedEnvProvider,
    mode,
    operatorReference,
    outliveParent,
    placement,
    request,
  } = input;
  const database = identity.databaseConnection();
  migrateManagedLaunches(database);
  migrateCodexStarts(database);

  if (request.parentConversationId !== undefined) {
    const parentCheck = identity.getConversation(request.parentConversationId);
    if (parentCheck.isErr()) {
      return parentCheck;
    }
  }

  const initialPromptDigest =
    request.initialPrompt === undefined
      ? null
      : createHash('sha256')
          .update(request.initialPrompt, 'utf-8')
          .digest('hex');

  const intent = JSON.stringify({
    ...(request.alias === undefined ? {} : { alias: request.alias }),
    ...(request.codexArgs === undefined
      ? {}
      : { codexArgs: request.codexArgs }),
    cwd: request.cwd,
    detectedEnvProvider,
    hostId: request.hostId,
    initialPromptDigest,
    mode,
    oneshotWaitMs: request.oneshotWaitMs ?? DEFAULT_ONESHOT_WAIT_MS,
    operatorReference,
    outliveParent,
    parentConversationId: request.parentConversationId ?? null,
    placement,
    readinessTimeoutMs:
      request.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS,
  });

  const existing = database
    .query<StartRow, [string, string]>(
      'SELECT * FROM managed_codex_starts WHERE host_id = ? AND idempotency_key = ?'
    )
    .get(request.hostId, request.idempotencyKey);

  if (existing !== null) {
    if (
      normalizeLegacyStationIntentJson(existing.intent) !==
        normalizeLegacyStationIntentJson(intent) ||
      existing.block_id === null
    ) {
      return Trails.Result.err(
        new Trails.ConflictError(
          'Cold-start idempotency key already exists with different or unresolved parameters'
        )
      );
    }
    return Trails.Result.ok({
      kind: 'replayed',
      receipt: rowToReceipt(existing, {
        alias: heldAlias(identity, request, existing.canonical_conversation_id),
        created: false,
        cwd: request.cwd,
      }),
    });
  }

  const nameable = checkAlias(identity, request);
  if (nameable.isErr()) {
    return nameable;
  }

  const launchToken = `lt_${randomBytes(16).toString('hex')}`;
  database.run(
    `INSERT INTO managed_codex_starts (
      host_id, idempotency_key, launch_token, mode, placement, intent,
      parent_conversation_id, outlive_parent, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      request.hostId,
      request.idempotencyKey,
      launchToken,
      mode,
      placement,
      intent,
      request.parentConversationId ?? null,
      outliveParent ? 1 : 0,
      new Date().toISOString(),
    ]
  );
  return Trails.Result.ok({ kind: 'reserved', launchToken });
};

const finalizeReadyStart = async (
  identity: IdentityStore,
  client: CodexStartClient,
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    launchToken: string;
    mode: CodexStartMode;
    operatorReference: string;
    outliveParent: boolean;
    placement: RexLaunchPlacement;
    readiness: CodexReadinessSignal;
    request: CodexStartRequest;
    spawned: RexLaunchReceipt;
  }>
): Promise<Trails.Result<CodexStartReceipt, Trails.TrailsError>> => {
  const {
    env,
    launchToken,
    mode,
    operatorReference,
    outliveParent,
    placement,
    readiness,
    request,
    spawned,
  } = input;
  const bound = registerAndAuthorizeReadyCodex(identity, {
    operatorReference,
    outliveParent,
    placement,
    readiness,
    request,
    spawned,
  });
  if (bound.isErr()) {
    return bound;
  }

  const database = identity.databaseConnection();
  const { canonicalConversationId, generation } = bound.value;
  if (request.alias !== undefined) {
    // The worker already runs, so a name that was taken meanwhile does not
    // fail the start. The receipt says that it has none.
    identity.assignAlias({
      alias: request.alias,
      conversationId: canonicalConversationId,
    });
  }
  database.run(
    `UPDATE managed_codex_starts
     SET native_session_id = ?, canonical_conversation_id = ?, generation = ?, readiness = 'ready'
     WHERE host_id = ? AND idempotency_key = ?`,
    [
      readiness.nativeSessionId,
      canonicalConversationId,
      generation,
      request.hostId,
      request.idempotencyKey,
    ]
  );

  const hasInitialPrompt =
    typeof request.initialPrompt === 'string' &&
    request.initialPrompt.trim().length > 0;
  let firstMessageSent = false;
  if (hasInitialPrompt && readiness.initialPromptSubmittedAt !== undefined) {
    firstMessageSent = true;
  } else if (request.initialPrompt && client.deliverPrompt) {
    firstMessageSent = await client.deliverPrompt({
      canonicalConversationId,
      hostId: request.hostId,
      nativeSessionId: readiness.nativeSessionId,
      parentConversationId: request.parentConversationId,
      prompt: request.initialPrompt,
    });
  }

  const artifactPath =
    mode === 'oneshot'
      ? await finishOneshotStart(database, client, {
          canonicalConversationId,
          env,
          generation,
          readiness,
          request,
          spawned,
        })
      : null;

  database.run(
    `UPDATE managed_codex_starts
     SET first_message_sent = ?, artifact_path = ?
     WHERE host_id = ? AND idempotency_key = ?`,
    [
      firstMessageSent ? 1 : 0,
      artifactPath,
      request.hostId,
      request.idempotencyKey,
    ]
  );

  return Trails.Result.ok({
    alias: heldAlias(identity, request, canonicalConversationId),
    artifactPath,
    blockId: spawned.blockId,
    canonicalConversationId,
    created: true,
    cwd: request.cwd,
    firstMessageSent,
    generation,
    hostId: request.hostId,
    launchToken,
    layerId: spawned.layerId ?? null,
    mode,
    nativeSessionId: readiness.nativeSessionId,
    outliveParent,
    parentConversationId: request.parentConversationId ?? null,
    placement,
    processGeneration: spawned.processGeneration,
    processPid: spawned.processPid,
    readiness: 'ready',
    windowId: spawned.windowId,
  });
};

export const startColdCodexAgent = async (
  identity: IdentityStore,
  request: CodexStartRequest,
  client: CodexStartClient,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<Trails.Result<CodexStartReceipt, Trails.TrailsError>> => {
  const validOperator = validateStartRequest(request);
  if (validOperator.isErr()) {
    return validOperator;
  }
  const mode: CodexStartMode = request.mode ?? 'interactive';
  const placement: RexLaunchPlacement = request.placement ?? 'detached';
  const readinessTimeoutMs =
    request.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  const outliveParent = request.outliveParent ?? false;
  const envSnapshot = readProviderSessionEnv(env, { personal: false });

  try {
    const reserved = reserveOrReplayColdStart(identity, {
      detectedEnvProvider: envSnapshot.detectedProvider,
      mode,
      operatorReference: validOperator.value,
      outliveParent,
      placement,
      request,
    });
    if (reserved.isErr()) {
      return reserved;
    }
    if (reserved.value.kind === 'replayed') {
      return Trails.Result.ok(reserved.value.receipt);
    }

    const { launchToken } = reserved.value;
    const database = identity.databaseConnection();
    const spawned = client.spawnColdCodex({
      codexArgs: request.codexArgs,
      cwd: request.cwd,
      hostId: request.hostId,
      idempotencyKey: request.idempotencyKey,
      launchToken,
      mode,
      placement,
      workspace: request.workspace,
    });
    if (spawned === null) {
      database.run(
        `DELETE FROM managed_codex_starts
         WHERE host_id = ? AND idempotency_key = ? AND block_id IS NULL`,
        [request.hostId, request.idempotencyKey]
      );
      return Trails.Result.err(
        new Trails.ConflictError(
          placement === 'float'
            ? 'Rex refused the cold-start before creating a block. A floating start needs an open window in the workspace; open the Dispatch tab or choose another placement'
            : 'Rex refused the cold-start before creating a block'
        )
      );
    }

    database.run(
      `UPDATE managed_codex_starts
       SET block_id = ?, window_id = ?, layer_id = ?, process_pid = ?, process_generation = ?
       WHERE host_id = ? AND idempotency_key = ?`,
      [
        spawned.blockId,
        spawned.windowId,
        spawned.layerId ?? null,
        spawned.processPid,
        spawned.processGeneration,
        request.hostId,
        request.idempotencyKey,
      ]
    );

    let initialPromptSubmittedAt: string | null = null;
    const readiness = await client.waitForReadiness({
      blockId: spawned.blockId,
      cwd: request.cwd,
      ...(request.initialPrompt === undefined
        ? {}
        : { initialPrompt: request.initialPrompt }),
      launchToken,
      onInitialPromptSubmitted: (submittedAt) => {
        initialPromptSubmittedAt = submittedAt;
      },
      processPid: spawned.processPid,
      timeoutMs: readinessTimeoutMs,
      workspace: request.workspace,
    });

    if (readiness === null) {
      const promptWasSubmitted = initialPromptSubmittedAt !== null;
      database.run(
        `UPDATE managed_codex_starts
         SET readiness = 'timed_out', first_message_sent = ?
         WHERE host_id = ? AND idempotency_key = ?`,
        [promptWasSubmitted ? 1 : 0, request.hostId, request.idempotencyKey]
      );
      return Trails.Result.ok({
        alias: null,
        artifactPath: null,
        blockId: spawned.blockId,
        canonicalConversationId: null,
        created: true,
        cwd: request.cwd,
        firstMessageSent: promptWasSubmitted,
        generation: null,
        hostId: request.hostId,
        launchToken,
        layerId: spawned.layerId ?? null,
        mode,
        nativeSessionId: null,
        outliveParent,
        parentConversationId: request.parentConversationId ?? null,
        placement,
        processGeneration: spawned.processGeneration,
        processPid: spawned.processPid,
        readiness: 'timed_out',
        windowId: spawned.windowId,
      });
    }

    const effectiveReadiness: CodexReadinessSignal =
      readiness.initialPromptSubmittedAt === undefined &&
      initialPromptSubmittedAt !== null
        ? { ...readiness, initialPromptSubmittedAt }
        : readiness;

    return await finalizeReadyStart(identity, client, {
      env,
      launchToken,
      mode,
      operatorReference: validOperator.value,
      outliveParent,
      placement,
      readiness: effectiveReadiness,
      request,
      spawned,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Cold-start Codex launch failed', error)
    );
  }
};

export const waitWithPolling = async <T>(
  poll: () => Promise<T | null> | T | null,
  timeoutMs: number,
  intervalMs = 150
): Promise<T | null> => {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const found = await poll();
    if (found !== null) {
      return found;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return null;
    }
    await setTimeout(Math.min(intervalMs, remaining));
  }
};
