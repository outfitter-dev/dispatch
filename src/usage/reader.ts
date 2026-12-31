import { Result, resource } from '@ontrails/core';

import type { HistoryEnv } from '../history/sources.js';
import type { Provider, UsageReport } from './contract.js';
import { reportUsage } from './report.js';

type UsageReader = (provider?: Provider) => UsageReport;

// Roots belong to the process serving the operator. An MCP client cannot
// select a path, and other trails need no access to these selectors.
export const usageReader = (env: HistoryEnv): UsageReader => {
  const { HOME, CLAUDE_CONFIG_DIR, CODEX_HOME, DISPATCH_HOME } = env;
  const roots = { CLAUDE_CONFIG_DIR, CODEX_HOME, DISPATCH_HOME, HOME };
  return (provider) => reportUsage(roots, Date.now(), provider);
};

export const usageReaderResource = resource<UsageReader>('usage.reader', {
  create: (context) => Result.ok(usageReader(context.env ?? {})),
  mock: () => usageReader({}),
});
