import type { PendingDeliveryRow } from './pending-delivery.js';

export type HeldBackReason = 'draft_wait' | 'probe_failure' | 'store_failure';

interface HeldBack {
  /** The scan moved past later messages for the same recipient. */
  passedLaterMessages: boolean;
  reason: HeldBackReason;
  readonly row: PendingDeliveryRow;
}

/** The delivery order of one tick. */
export type DeliveryTick = Readonly<{
  /** The message is done: it went out, or it was refused for good. */
  done: (row: PendingDeliveryRow) => void;
  /** The message could not be finished on this tick. */
  holdBack: (row: PendingDeliveryRow, reason: HeldBackReason) => void;
  /** Held-back messages first, then what the scan found. */
  rows: readonly PendingDeliveryRow[];
  /** How many messages waited behind one that a draft held back. */
  waitedOnDrafts: () => number;
  /**
   * Whether the message waits for an earlier one to the same recipient: one
   * that is held back, or one that is done on this tick, in which case the
   * scan comes back for this message.
   */
  waitsBehind: (row: PendingDeliveryRow) => boolean;
}>;

/**
 * Remembers the oldest message of each recipient that a tick could not finish
 * (a draft in the pane, a pane that could not be read, a delivery that a
 * locked database could not record). The delivery scan has
 * moved on by the next tick, so that message is tried again first, wherever
 * the scan has got to, and the recipient's later messages wait behind it.
 * When it is done, the scan is sent back to it for the ones that waited, so
 * each recipient still gets its messages oldest first.
 */
export const createHeldBackDeliveries = (
  options: Readonly<{
    /** Moves the scan back so it resumes right after this message. */
    rewindScan: (row: PendingDeliveryRow) => void;
    /** The message, when it is still waiting for delivery. */
    stillPending: (row: PendingDeliveryRow) => PendingDeliveryRow | null;
  }>
): { startTick: (scanned: readonly PendingDeliveryRow[]) => DeliveryTick } => {
  const heldBack = new Map<string, HeldBack>();

  const startTick = (scanned: readonly PendingDeliveryRow[]): DeliveryTick => {
    const released = new Set<string>();
    const release = (held: HeldBack): void => {
      heldBack.delete(held.row.recipient_actor_id);
      if (held.passedLaterMessages) {
        released.add(held.row.recipient_actor_id);
        options.rewindScan(held.row);
      }
    };

    const retried: PendingDeliveryRow[] = [];
    for (const held of heldBack.values()) {
      const row = options.stillPending(held.row);
      if (row === null) {
        release(held);
      } else {
        retried.push(row);
      }
    }
    const retriedIds = new Set(retried.map((row) => row.id));
    let waitedOnDrafts = 0;

    return {
      done: (row) => {
        const held = heldBack.get(row.recipient_actor_id);
        if (held !== undefined) {
          release(held);
        }
      },
      holdBack: (row, reason) => {
        const held = heldBack.get(row.recipient_actor_id);
        if (held === undefined) {
          heldBack.set(row.recipient_actor_id, {
            passedLaterMessages: false,
            reason,
            row,
          });
        } else {
          held.reason = reason;
        }
      },
      rows: [...retried, ...scanned.filter((row) => !retriedIds.has(row.id))],
      waitedOnDrafts: () => waitedOnDrafts,
      waitsBehind: (row) => {
        if (released.has(row.recipient_actor_id)) {
          return true;
        }
        const ahead = heldBack.get(row.recipient_actor_id);
        if (ahead === undefined || ahead.row.id === row.id) {
          return false;
        }
        ahead.passedLaterMessages = true;
        waitedOnDrafts += ahead.reason === 'draft_wait' ? 1 : 0;
        return true;
      },
    };
  };

  return { startTick };
};
