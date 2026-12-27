import type { Database } from 'bun:sqlite';

import { ConflictError, Result } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';

import { normalizeLegacyStationIntentJson } from '../store/identity/host-migration.js';
import type { IdentityStore } from '../store/identity/store.js';
import { finalizeLaunch } from './managed-launch.js';
import type {
  ManagedLaunchReceipt,
  ManagedLaunchRequest,
  ManagedLaunchTarget,
  RexLaunchReceipt,
} from './managed-launch.js';
import { migrateManagedLaunches } from './managed-launch-schema.js';

export type LaunchSearch =
  | Readonly<{ found: 'nothing' }>
  | Readonly<{ found: 'process'; runtime: RexLaunchReceipt }>
  | Readonly<{ found: 'unclear'; reason: string }>;

/**
 * Looks for the process of a launch on the whole Rex server. `blockId` is the
 * block that Rex had returned, if its answer arrived. `nothing` is a promise
 * that the launch left no process behind.
 */
export type FindLaunched = (
  search: Readonly<{
    blockId: string | null;
    /** Blocks that belong to other agents. */
    otherBlockIds: ReadonlySet<string>;
    target: ManagedLaunchTarget;
  }>
) => LaunchSearch;

const blockSchema = z.object({
  blockId: z.string(),
  cliVersion: z.string().optional(),
});

const storedIntentSchema = z.object({
  target: z.object({
    cwd: z.string(),
    placement: z.enum(['detached', 'float', 'window']).optional(),
    workspace: z.object({ instanceId: z.string() }),
  }),
});

const readBlock = (receipt: string | null) =>
  receipt === null ? null : blockSchema.parse(JSON.parse(receipt));

const otherBlocks = (
  database: Database,
  conversationId: string
): ReadonlySet<string> =>
  new Set(
    database
      .query<{ receipt: string }, [string]>(
        `SELECT receipt FROM managed_rex_launches
         WHERE conversation_id <> ? AND receipt IS NOT NULL AND state <> 'closed'`
      )
      .all(conversationId)
      .flatMap(({ receipt }) => readBlock(receipt)?.blockId ?? [])
  );

/**
 * Settles a launch whose outcome was never recorded, such as when Rex
 * disconnected before it answered. It takes over the process when there is
 * one, and closes the attempt when there is provably none, which gives null and
 * lets the caller launch again. Anything unclear stays held.
 */
export const recoverPendingLaunch = (
  identity: IdentityStore,
  request: Omit<ManagedLaunchRequest, 'cwd' | 'idempotencyKey' | 'placement'>,
  options: Readonly<{ find: FindLaunched; keyPrefix: string }>
): Result<ManagedLaunchReceipt | null, TrailsError> => {
  const database = identity.databaseConnection();
  const { canonicalConversationId, hostId, workspace } = request;
  const generation = request.expectedGeneration + 1;
  migrateManagedLaunches(database);
  const pending = database
    .query<
      { idempotencyKey: string; intent: string; receipt: string | null },
      [string, string, number]
    >(
      `SELECT idempotency_key AS idempotencyKey, intent, receipt
       FROM managed_rex_launches
       WHERE host_id = ? AND conversation_id = ? AND generation = ? AND state = 'pending'`
    )
    .get(hostId, canonicalConversationId, generation);
  if (pending === null) {
    return Result.ok(null);
  }
  const { idempotencyKey } = pending;
  if (!idempotencyKey.startsWith(options.keyPrefix)) {
    return Result.err(
      new ConflictError('Another launch of this agent is unresolved')
    );
  }
  const { target: stored } = storedIntentSchema.parse(
    JSON.parse(normalizeLegacyStationIntentJson(pending.intent))
  );
  const block = readBlock(pending.receipt);
  const target: ManagedLaunchTarget = {
    canonicalConversationId,
    cwd: stored.cwd,
    generation,
    hostId,
    nativeSessionId: request.nativeSessionId,
    ...(stored.placement === undefined ? {} : { placement: stored.placement }),
    profileKey: request.profileKey,
    provider: request.provider,
    workspace,
  };
  const search = options.find({
    blockId: block?.blockId ?? null,
    otherBlockIds: otherBlocks(database, canonicalConversationId),
    target,
  });
  if (search.found === 'unclear') {
    return Result.err(
      new ConflictError(`An earlier try is unresolved: ${search.reason}`)
    );
  }
  if (search.found === 'nothing') {
    database.run(
      `UPDATE managed_rex_launches SET state = 'closed'
       WHERE host_id = ? AND idempotency_key = ? AND state = 'pending' AND receipt IS ?`,
      [hostId, idempotencyKey, pending.receipt]
    );
    return Result.ok(null);
  }
  if (stored.workspace.instanceId !== workspace.instanceId) {
    return Result.err(
      new ConflictError(
        `An earlier try is unresolved: it runs in ${search.runtime.blockId}, and Rex was restarted since`
      )
    );
  }
  const runtime: RexLaunchReceipt = {
    ...search.runtime,
    ...(block?.cliVersion === undefined
      ? {}
      : { cliVersion: block.cliVersion }),
  };
  database.run(
    `UPDATE managed_rex_launches SET receipt = ?
     WHERE host_id = ? AND idempotency_key = ? AND state = 'pending'`,
    [JSON.stringify(runtime), hostId, idempotencyKey]
  );
  return finalizeLaunch(
    identity,
    {
      ...request,
      cwd: stored.cwd,
      idempotencyKey,
      ...(stored.placement === undefined
        ? {}
        : { placement: stored.placement }),
    },
    target,
    runtime
  );
};
