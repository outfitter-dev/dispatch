import { existsSync } from 'node:fs';
import { join } from 'node:path';

export type DailyHookFile = Readonly<{ day: string; path: string }>;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The hook capture files a reader scans, oldest first. Captures land in the
 * file for the UTC day they were written, so a reader that starts or keeps
 * polling after 00:00 UTC still needs the previous day's file.
 */
export const dailyHookFiles = (
  hookStateDir: string,
  now: Date
): DailyHookFile[] =>
  [new Date(now.getTime() - DAY_MS), now]
    .map((moment) => {
      const day = moment.toISOString().slice(0, 10);
      return { day, path: join(hookStateDir, `${day}.jsonl`) };
    })
    .filter((file) => existsSync(file.path));
