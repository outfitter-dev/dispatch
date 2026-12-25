import {
  isAtTeardownBoundary,
  listUnsentArmedTeardowns,
} from '../runtime/agent-stop.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { ObservationStore } from '../store/observations/store.js';

const FIRST_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 60_000;

export type ArmedTeardownRetry = Readonly<{
  /** Runs one armed teardown and schedules a later retry when it fails. */
  attempt: (conversationId: string) => Promise<void>;
  /** Retries armed teardowns that are due and already at a turn boundary. */
  retryDue: () => Promise<void>;
}>;

/**
 * An armed teardown runs when the daemon sees the turn end. If that attempt
 * fails before the exit is sent (Rex unavailable or refusing, daemon interrupted), nothing
 * else would run it for an idle agent, so the daemon retries it with backoff.
 */
export const createArmedTeardownRetry = (
  options: Readonly<{
    clock: () => Date;
    hostId: string;
    identity: IdentityStore;
    observations: ObservationStore;
    /** Returns whether the teardown settled; a throw counts as a failure. */
    run: (conversationId: string) => Promise<boolean>;
  }>
): ArmedTeardownRetry => {
  const failures = new Map<string, { attempts: number; notBeforeMs: number }>();

  const attempt = async (conversationId: string): Promise<void> => {
    let settled = false;
    try {
      settled = await options.run(conversationId);
    } catch {
      settled = false;
    }
    if (settled) {
      failures.delete(conversationId);
      return;
    }
    const attempts = (failures.get(conversationId)?.attempts ?? 0) + 1;
    const delayMs = Math.min(
      MAX_RETRY_DELAY_MS,
      FIRST_RETRY_DELAY_MS * 2 ** Math.min(attempts - 1, 5)
    );
    failures.set(conversationId, {
      attempts,
      notBeforeMs: options.clock().getTime() + delayMs,
    });
  };

  const retryDue = async (): Promise<void> => {
    const arms = listUnsentArmedTeardowns(options.identity, options.hostId);
    const armed = new Set(arms.map((arm) => arm.conversationId));
    for (const conversationId of failures.keys()) {
      if (!armed.has(conversationId)) {
        failures.delete(conversationId);
      }
    }
    const nowMs = options.clock().getTime();
    for (const arm of arms) {
      const failure = failures.get(arm.conversationId);
      if (
        (failure === undefined || failure.notBeforeMs <= nowMs) &&
        isAtTeardownBoundary(options.observations, arm.conversationId)
      ) {
        await attempt(arm.conversationId);
      }
    }
  };

  return { attempt, retryDue };
};
