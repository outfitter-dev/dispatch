# Turn completions across session changes

A session start or end invalidates older work while retaining the last known activity. A subsequent Stop must not turn that historical work into an unseen completion. The counter uses capture time with journal sequence as the tie-breaker, just like the read projection. This changes future increments only. It preserves both counters already on disk.

Run `bun test __tests__/observation-completion.test.ts` against the local SQLite fixtures. Before the fix, the resumed session reported `done` and a Stop after an equal-time end incremented the counter. With the fix both counts remain zero. New work still counts once, including work after a start at the same capture time or a start received out of order.
