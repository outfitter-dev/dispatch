import type { Database } from 'bun:sqlite';

import { readDispatchConfig } from '../cli/config.js';
import { resolveLocalHostId } from '../store/identity/local-host.js';
import type { LocalHostEnv } from '../store/identity/local-host.js';
import type { Provider } from '../store/identity/types.js';
import type { ManagedCli } from '../versions/catalog.js';
import { isOlderVersion } from '../versions/report.js';
import type { AgentReadModel } from './schemas.js';

export const providerClis: Readonly<Record<Provider, ManagedCli>> = {
  antigravity: 'agy',
  claude: 'claude',
  codex: 'codex',
};

export type OutdatedSession = Readonly<{
  agentId: string;
  cli: ManagedCli;
  installedVersion: string;
  launchedVersion: string;
  provider: Provider;
}>;

const MAX_OUTDATED_SESSIONS = 100;

/** The host launches use: the environment's, then the saved server's. */
export const launchHostId = (
  database: Database,
  env: LocalHostEnv
): string | null => {
  const selected = resolveLocalHostId(database, env);
  if (selected !== null) {
    return selected;
  }
  const config = readDispatchConfig(env);
  if (config.isErr()) {
    return null;
  }
  return resolveLocalHostId(database, {
    DISPATCH_HOST_NAME: config.value.hostName ?? 'local',
    ...env,
  });
};

interface LaunchedSessionRow {
  conversation_id: string;
  launched_cli_version: string;
  provider: Provider;
}

/**
 * Lists this host's current sessions that Dispatch launched with an older CLI
 * than the one installed now. A session counts as current until Dispatch
 * records its end, which does not prove that its process is still running.
 */
export const listOutdatedSessions = (
  database: Database,
  env: LocalHostEnv,
  installed: ReadonlyMap<ManagedCli, string | null>
): Readonly<{ sessions: OutdatedSession[]; truncated: boolean }> => {
  const hostId = launchHostId(database, env);
  if (hostId === null) {
    return { sessions: [], truncated: false };
  }
  const rows = database
    .query<LaunchedSessionRow, [string]>(
      `SELECT rb.conversation_id, rb.provider, rb.launched_cli_version
       FROM runtime_bindings AS rb
       JOIN conversations AS c ON c.id = rb.conversation_id
       WHERE rb.host_id = ? AND rb.is_current = 1 AND rb.ended_at IS NULL
         AND rb.launched_cli_version IS NOT NULL AND c.archived_at IS NULL
       ORDER BY rb.bound_at DESC, rb.conversation_id`
    )
    .all(hostId);
  const sessions = rows.flatMap((row) => {
    const cli = providerClis[row.provider];
    const installedVersion = installed.get(cli) ?? null;
    return installedVersion !== null &&
      isOlderVersion(row.launched_cli_version, installedVersion) === true
      ? [
          {
            agentId: row.conversation_id,
            cli,
            installedVersion,
            launchedVersion: row.launched_cli_version,
            provider: row.provider,
          },
        ]
      : [];
  });
  return {
    sessions: sessions.slice(0, MAX_OUTDATED_SESSIONS),
    truncated: sessions.length > MAX_OUTDATED_SESSIONS,
  };
};

/**
 * The launch-time version of an agent that this host can compare, or null for
 * an ended session, another host, or a session Dispatch did not launch.
 */
export const comparableLaunch = (
  database: Database,
  env: LocalHostEnv,
  agent: AgentReadModel
): Readonly<{ cli: ManagedCli; launchedVersion: string }> | null => {
  const launchedVersion = agent.runtimeBinding?.launchedCliVersion ?? null;
  return launchedVersion === null ||
    agent.runtimeBinding?.endedAt !== null ||
    launchHostId(database, env) !== agent.hostId
    ? null
    : { cli: providerClis[agent.provider], launchedVersion };
};
