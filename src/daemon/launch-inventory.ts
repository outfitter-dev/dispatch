const FIRST_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 60_000;
const MAX_RETRIES = 5;

export type LaunchInventory = Readonly<{
  /** Takes an inventory that is due again after an incomplete one. */
  retryDue: () => Promise<void>;
  /** Takes an inventory now and reports what it closed. */
  take: (trigger: string) => Promise<void>;
}>;

/**
 * Inventories of the managed launches, taken when the Rex event stream starts
 * and when its first event shows it is live. One that could not inspect every
 * launch (Rex still restarting) proves nothing about the ones it missed, so it
 * is taken again with backoff, a bounded number of times.
 */
export const createLaunchInventory = (
  options: Readonly<{
    clock: () => Date;
    /** Reports the launches that the inventory closed. */
    report: (trigger: string) => Promise<void>;
    /** Returns whether every open launch was inspected; a throw counts as no. */
    run: () => boolean;
  }>
): LaunchInventory => {
  let retry: { attempts: number; notBeforeMs: number; trigger: string } | null =
    null;

  const attempt = async (trigger: string, attempts: number): Promise<void> => {
    let complete = false;
    try {
      complete = options.run();
    } catch {
      complete = false;
    }
    retry =
      complete || attempts >= MAX_RETRIES
        ? null
        : {
            attempts: attempts + 1,
            notBeforeMs:
              options.clock().getTime() +
              Math.min(
                MAX_RETRY_DELAY_MS,
                FIRST_RETRY_DELAY_MS * 2 ** attempts
              ),
            trigger,
          };
    await options.report(trigger);
  };

  return {
    retryDue: async () => {
      if (retry !== null && retry.notBeforeMs <= options.clock().getTime()) {
        await attempt(retry.trigger, retry.attempts);
      }
    },
    take: (trigger) => attempt(trigger, 0),
  };
};
