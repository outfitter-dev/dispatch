import { readHostEnv } from '@skillset/legend/hosts';
import type { HostEnvResult, HostReading } from '@skillset/legend/hosts';
import { readSessionEnv, sessions } from '@skillset/legend/sessions';
import type {
  ReadSessionEnvOptions,
  SessionEnvProviderReading,
  SessionEnvReading,
  SessionEnvResult,
} from '@skillset/legend/sessions';

export type SessionEnvProvider = (typeof sessions.targets)[number];

export type EnvironmentRecord = Readonly<Record<string, string | undefined>>;

export type ProviderSessionFacts = Readonly<{
  processPid: number | null;
  projectDir: string | null;
  provider: SessionEnvProvider;
  remote: boolean;
  remoteSessionId: string | null;
  sessionId: string | null;
  threadId: string | null;
}>;

export type ProviderSessionEnvSnapshot = Readonly<{
  /**
   * Present only when exactly one provider has distinctive, verified session
   * environment markers. Remains `null` when none or multiple providers match
   * so inherited variables never cause silent misattribution.
   */
  detectedProvider: SessionEnvProvider | null;
  distinctiveProviders: readonly SessionEnvProvider[];
  facts: ProviderSessionFacts | null;
  providers: SessionEnvResult['providers'];
}>;

export type RexHostEnv = Readonly<{
  blockId: string | null;
  server: string | null;
  session: string | null;
}>;

export type RuntimeHostEnvSnapshot = Readonly<{
  hosts: HostEnvResult['hosts'];
  rex: RexHostEnv | null;
}>;

export type AgentEnvironmentSnapshot = Readonly<{
  hosts: RuntimeHostEnvSnapshot;
  session: ProviderSessionEnvSnapshot;
}>;

const findReadVarByRole = (
  reading: SessionEnvProviderReading,
  role: string,
  options: { allowUnverified?: boolean } = {}
): Extract<SessionEnvReading, { status: 'read' }> | undefined => {
  for (const entry of Object.values(reading.vars)) {
    if (
      entry.status === 'read' &&
      entry.role === role &&
      (options.allowUnverified === true || entry.evidence !== 'unverified')
    ) {
      return entry;
    }
  }
  return undefined;
};

const parsePositivePid = (value: string | undefined): number | null => {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

export const extractProviderSessionFacts = (
  providers: SessionEnvResult['providers'],
  provider: SessionEnvProvider
): ProviderSessionFacts | null => {
  const reading = providers[provider];
  if (reading === undefined) {
    return null;
  }
  const sessionId = findReadVarByRole(reading, 'session-id')?.value ?? null;
  const threadId = findReadVarByRole(reading, 'thread-id')?.value ?? null;
  const processPid = parsePositivePid(
    findReadVarByRole(reading, 'process-id')?.value
  );
  const projectDir = findReadVarByRole(reading, 'project-dir')?.value ?? null;
  const remoteMarker = findReadVarByRole(reading, 'remote-marker');
  const remote = remoteMarker?.matchesRecordedValue === true;
  const remoteSessionId =
    findReadVarByRole(reading, 'remote-session-id')?.value ?? null;
  return {
    processPid,
    projectDir,
    provider,
    remote,
    remoteSessionId,
    sessionId,
    threadId,
  };
};

/**
 * Read provider session environment variables via `@skillset/legend/sessions`.
 *
 * Defaults to `{ personal: false }` so personal data (such as user email) is
 * withheld unless explicitly requested. Environment readings are inherited
 * hints, not proof of active runtime ownership.
 */
export const readProviderSessionEnv = (
  env: EnvironmentRecord,
  options?: ReadSessionEnvOptions
): ProviderSessionEnvSnapshot => {
  const result = readSessionEnv(env, { personal: options?.personal ?? false });
  const distinctiveProviders = sessions.targets.filter(
    (target) => result.providers[target]?.distinctive === true
  );
  const detectedProvider =
    distinctiveProviders.length === 1
      ? (distinctiveProviders[0] ?? null)
      : null;
  const facts =
    detectedProvider === null
      ? null
      : extractProviderSessionFacts(result.providers, detectedProvider);
  return {
    detectedProvider,
    distinctiveProviders,
    facts,
    providers: result.providers,
  };
};

export const findHostReading = (
  hosts: readonly HostReading[],
  hostId: string
): HostReading | null => hosts.find((entry) => entry.host === hostId) ?? null;

/**
 * Read terminal, multiplexer, editor, and agent workspace host claims via
 * `@skillset/legend/hosts`.
 *
 * Reported locations are inherited environment claims, not proof that a host
 * pane or server is still alive or owned by Dispatch Next.
 */
export const readRuntimeHostEnv = (
  env: EnvironmentRecord
): RuntimeHostEnvSnapshot => {
  const { hosts } = readHostEnv(env);
  const rexEntry = findHostReading(hosts, 'rex');
  const rex: RexHostEnv | null =
    rexEntry === null
      ? null
      : {
          blockId: rexEntry.fields.pane ?? null,
          server: rexEntry.fields.socket ?? null,
          session: rexEntry.fields.session ?? null,
        };
  return { hosts, rex };
};

/**
 * Read both provider session hints and runtime host/multiplexer claims from an
 * explicit environment mapping without touching ambient `process.env`.
 */
export const readAgentEnvironment = (
  env: EnvironmentRecord,
  options?: ReadSessionEnvOptions
): AgentEnvironmentSnapshot => ({
  hosts: readRuntimeHostEnv(env),
  session: readProviderSessionEnv(env, options),
});
