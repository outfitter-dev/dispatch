import * as Trails from '@ontrails/core';

const NOTICE_ATTEMPT_LIMIT = 5;

export type NoticeRetry = Readonly<{
  /**
   * True when the notice for this event could not be stored and the caller
   * should leave the event unreported for its next pass.
   */
  shouldRetry: (
    eventId: string,
    notice: Trails.Result<unknown, Trails.TrailsError>
  ) => boolean;
}>;

/**
 * Decides whether a failed parent notice holds its event back. A notice is
 * keyed by its event, so writing it again never makes a copy.
 *
 * Only an internal failure, such as a locked database, is retried. A refusal
 * that will not change, such as an archived parent, lets the event through.
 * So does a failure that outlasts the attempt limit, so one notice cannot
 * hold back every later event.
 */
export const createNoticeRetry = (): NoticeRetry => {
  const attempts = new Map<string, number>();
  return {
    shouldRetry: (eventId, notice) => {
      if (notice.isOk() || !(notice.error instanceof Trails.InternalError)) {
        attempts.delete(eventId);
        return false;
      }
      const made = (attempts.get(eventId) ?? 0) + 1;
      if (made >= NOTICE_ATTEMPT_LIMIT) {
        attempts.delete(eventId);
        return false;
      }
      attempts.set(eventId, made);
      return true;
    },
  };
};
