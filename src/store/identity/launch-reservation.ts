import type { Database } from 'bun:sqlite';

/** Internal authority for finalizing one previously persisted launch claim. */
export const managedLaunchReservation = Symbol('managed launch reservation');

export type ManagedLaunchReservation = Readonly<{
  generation: number;
  idempotencyKey: string;
  stationId: string;
}>;

export const pendingLaunchAllowsBinding = (
  database: Database,
  conversationId: string,
  stationId: string,
  expectedGeneration: number,
  reservation: ManagedLaunchReservation | undefined
): boolean => {
  const table = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_rex_launches'"
    )
    .get();
  if (table === null) {
    return true;
  }
  const pending = database
    .query<ManagedLaunchReservation, [string]>(
      `SELECT station_id AS stationId, idempotency_key AS idempotencyKey, generation
       FROM managed_rex_launches WHERE conversation_id = ? AND state = 'pending'`
    )
    .get(conversationId);
  if (pending === null) {
    return true;
  }
  return (
    reservation?.stationId === pending.stationId &&
    reservation.idempotencyKey === pending.idempotencyKey &&
    reservation.generation === pending.generation &&
    stationId === pending.stationId &&
    expectedGeneration + 1 === pending.generation
  );
};
