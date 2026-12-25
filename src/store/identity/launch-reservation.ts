import type { Database } from 'bun:sqlite';

/** Internal authority for finalizing one previously persisted launch claim. */
export const managedLaunchReservation = Symbol('managed launch reservation');

export type ManagedLaunchReservation = Readonly<{
  generation: number;
  idempotencyKey: string;
  hostId: string;
}>;

const launchesTableExists = (database: Database): boolean =>
  database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_launches'"
    )
    .get() !== null;

/** Whether a managed launch has reserved this conversation and not yet finished. */
export const hasPendingManagedLaunch = (
  database: Database,
  conversationId: string
): boolean =>
  launchesTableExists(database) &&
  database
    .query<{ present: number }, [string]>(
      `SELECT 1 AS present FROM managed_rex_launches
       WHERE conversation_id = ? AND state = 'pending'`
    )
    .get(conversationId) !== null;

export const pendingLaunchAllowsBinding = (
  database: Database,
  conversationId: string,
  hostId: string,
  expectedGeneration: number,
  reservation: ManagedLaunchReservation | undefined
): boolean => {
  if (!launchesTableExists(database)) {
    return true;
  }
  const pending = database
    .query<ManagedLaunchReservation, [string]>(
      `SELECT host_id AS hostId, idempotency_key AS idempotencyKey, generation
       FROM managed_rex_launches WHERE conversation_id = ? AND state = 'pending'`
    )
    .get(conversationId);
  if (pending === null) {
    return true;
  }
  return (
    reservation?.hostId === pending.hostId &&
    reservation.idempotencyKey === pending.idempotencyKey &&
    reservation.generation === pending.generation &&
    hostId === pending.hostId &&
    expectedGeneration + 1 === pending.generation
  );
};
