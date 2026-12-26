import { z } from 'zod';

export const rexBlockId = z.string().regex(/^block:[a-z0-9-]+$/);
const rexWindowId = z.string().regex(/^window:[a-z0-9-]+$/);
export const rexProcessId = z.number().int().positive().max(2_147_483_647);
export const rexProcessGeneration = z.string().min(1).max(64);
export const rexAgentProvider = z.enum(['antigravity', 'claude', 'codex']);
export const rexProgramStatusState = z.enum([
  'idle',
  'working',
  'done',
  'blocked',
  'error',
]);
export const rexActivityState = z.enum([
  'idle',
  'working',
  'done',
  'blocked',
  'error',
  'exited',
  'unknown',
]);
const attention = z.enum(['auth', 'permission', 'question']);

export const rexFocusReceipt = z.object({
  blockId: rexBlockId,
  windowId: rexWindowId,
});

export const rexActivityChildRow = z.object({
  attention: attention.nullable(),
  id: z.string().min(1).max(128),
  progress: z.number().int().min(0).max(100).nullable(),
  reportedAt: z.string(),
  state: rexProgramStatusState,
});

export const rexResumeCorroboration = z.object({
  authority: z.enum(['trusted_rule', 'unverified_evidence']),
  chosen: z.boolean(),
  corroboratedNativeSessionId: z.string().uuid().nullable(),
  cwd: z.string().nullable(),
  envVarNames: z.array(z.string()),
  ownerName: z.string(),
  ownerPid: rexProcessId,
  program: z.string(),
  reportedAt: z.string(),
  rule: z.string().nullable(),
  source: z.enum(['detected', 'reported', 'unknown']),
  trusted: z.boolean(),
  untrustedReason: z.string().nullable(),
});

export const rexActivityRow = rexFocusReceipt.extend({
  attention: attention.nullable(),
  children: z.array(rexActivityChildRow),
  processGeneration: rexProcessGeneration.nullable(),
  processPid: rexProcessId.nullable(),
  progress: z.number().int().min(0).max(100).nullable(),
  provider: rexAgentProvider,
  reportedAt: z.string().nullable(),
  resume: rexResumeCorroboration.nullable(),
  state: rexActivityState,
  windowId: rexWindowId
    .nullable()
    .describe('Null for an agent that runs without a window'),
});

const processIdentity = z.object({
  name: z.string(),
  pid: rexProcessId,
});

const statusRecordSchema = z.object({
  app: z.string().optional(),
  effective_app: z.string().optional(),
  id: z.string().nullish(),
  kind: z.string().nullish(),
  owner: z
    .object({
      name: z.string().optional(),
      pid: rexProcessId,
    })
    .nullish(),
  progress: z.number().int().min(0).max(255).nullish(),
  state: z.string(),
  updated_at: z.string(),
});

export const rexResumeRecordSchema = z.object({
  chosen: z.boolean().optional(),
  command: z.array(z.string()),
  cwd: z.string().nullish(),
  env: z.array(z.string()).optional(),
  owner: z.object({
    name: z.string(),
    pid: rexProcessId,
  }),
  program: z.string(),
  reported_at: z.string(),
  reported_command: z.array(z.string()).optional(),
  rule: z.string().nullish(),
  source: z.string().nullish(),
  trusted: z.boolean().optional(),
  untrusted_reason: z.string().nullish(),
});

export const rexActivityPane = z.object({
  block_id: rexBlockId,
  process: z.object({
    foreground: processIdentity.nullish(),
    last_exit: z.object({ exit_code: z.number().int() }).nullish(),
  }),
  process_generation: rexProcessGeneration.nullish(),
  records: z
    .array(statusRecordSchema)
    .or(z.strictObject({}).transform(() => [])),
  reported_process_exited: z.boolean().optional(),
  resume_records: z
    .array(rexResumeRecordSchema)
    .or(z.strictObject({}).transform(() => []))
    .optional(),
  window_id: rexWindowId.nullish(),
});

const canonicalState = (
  state: string
): z.infer<typeof rexProgramStatusState> | null => {
  const parsed = rexProgramStatusState.safeParse(state);
  return parsed.success ? parsed.data : null;
};

const uuidSchema = z.string().uuid();

const normalizeProviderName = (
  value: string | undefined
): z.infer<typeof rexAgentProvider> | null => {
  if (!value) {
    return null;
  }
  const lower = value.toLowerCase();
  // agy can swap its executable while updating and leave the current process
  // running under the original binary with a timestamped .old suffix.
  if (lower === 'antigravity' || /^agy(?:\.exe|\.[0-9]+\.old)?$/.test(lower)) {
    return 'antigravity';
  }
  if (lower === 'codex' || lower === 'codex.exe') {
    return 'codex';
  }
  if (lower === 'claude' || lower === 'claude.exe' || lower === 'claude-code') {
    return 'claude';
  }
  return null;
};

const extractCorroboratedUuid = (
  program: string,
  command: readonly string[]
): string | null => {
  const provider = normalizeProviderName(program);
  if (provider === 'claude') {
    for (let index = 0; index < command.length; index += 1) {
      const arg = command[index];
      const next = command[index + 1];
      if (
        (arg === '--resume' || arg === '-r') &&
        next !== undefined &&
        uuidSchema.safeParse(next).success
      ) {
        return next;
      }
      if (arg?.startsWith('--resume=')) {
        const candidate = arg.slice('--resume='.length);
        if (uuidSchema.safeParse(candidate).success) {
          return candidate;
        }
      }
    }
    return null;
  }
  if (provider === 'codex') {
    const resumeIndex = command.indexOf('resume');
    if (resumeIndex !== -1) {
      for (let index = resumeIndex + 1; index < command.length; index += 1) {
        const candidate = command[index];
        if (
          candidate !== undefined &&
          !candidate.startsWith('-') &&
          uuidSchema.safeParse(candidate).success
        ) {
          return candidate;
        }
      }
    }
  }
  return null;
};

const extractEnvVarNames = (env: readonly string[] | undefined): string[] => {
  if (!env) {
    return [];
  }
  const names: string[] = [];
  for (const entry of env) {
    const eqIndex = entry.indexOf('=');
    const name = eqIndex === -1 ? entry : entry.slice(0, eqIndex);
    if (name.length > 0) {
      names.push(name);
    }
  }
  return names;
};

/**
 * Projects a Rex OSC 7577 resume record into redacted, trust-aware metadata.
 * Raw command arguments, reported_command, and env values are never returned
 * because Rex documents that they may carry secrets.
 */
const resolveResumeSource = (
  source: string | null | undefined
): 'detected' | 'reported' | 'unknown' => {
  if (source === 'detected') {
    return 'detected';
  }
  if (source === 'reported' || source === undefined || source === null) {
    return 'reported';
  }
  return 'unknown';
};

export const projectRexResumeRecord = (
  record: z.infer<typeof rexResumeRecordSchema>
): z.infer<typeof rexResumeCorroboration> => {
  const trusted = record.trusted === true && Boolean(record.rule);
  const source = resolveResumeSource(record.source);
  return {
    authority: trusted ? 'trusted_rule' : 'unverified_evidence',
    chosen: record.chosen === true,
    corroboratedNativeSessionId: extractCorroboratedUuid(
      record.program,
      record.command
    ),
    cwd: record.cwd ?? null,
    envVarNames: extractEnvVarNames(record.env),
    ownerName: record.owner.name,
    ownerPid: record.owner.pid,
    program: record.program,
    reportedAt: record.reported_at,
    rule: trusted ? (record.rule ?? null) : null,
    source,
    trusted,
    untrustedReason: trusted ? null : (record.untrusted_reason ?? null),
  };
};

const clampProgress = (value: number | null | undefined): number | null => {
  if (typeof value !== 'number' || value < 0 || value > 100) {
    return null;
  }
  return value;
};

const matchProviderForPane = (
  foreground: z.infer<typeof processIdentity>,
  records: readonly z.infer<typeof statusRecordSchema>[],
  resumeRecords: readonly z.infer<typeof rexResumeRecordSchema>[] | undefined
): z.infer<typeof rexAgentProvider> | null => {
  const fromProcess = normalizeProviderName(foreground.name);
  if (fromProcess !== null) {
    return fromProcess;
  }
  for (const item of records) {
    if (!item.id && item.owner?.pid === foreground.pid) {
      const fromApp =
        normalizeProviderName(item.app) ??
        normalizeProviderName(item.effective_app);
      if (fromApp !== null) {
        return fromApp;
      }
    }
  }
  for (const entry of resumeRecords ?? []) {
    if (
      entry.owner.pid === foreground.pid &&
      (entry.owner.name.length === 0 || entry.owner.name === foreground.name)
    ) {
      const fromProgram = normalizeProviderName(entry.program);
      if (fromProgram !== null) {
        return fromProgram;
      }
    }
  }
  return null;
};

const matchProviderForExitedPane = (
  records: readonly z.infer<typeof statusRecordSchema>[]
): z.infer<typeof rexAgentProvider> | null => {
  for (const item of records) {
    if (!item.id) {
      const fromApp =
        normalizeProviderName(item.app) ??
        normalizeProviderName(item.effective_app);
      if (fromApp !== null) {
        return fromApp;
      }
    }
  }
  return null;
};

const matchingResumeForOwner = (
  records: readonly z.infer<typeof rexResumeRecordSchema>[] | undefined,
  foreground: z.infer<typeof processIdentity>
): z.infer<typeof rexResumeCorroboration> | null => {
  if (!records || records.length === 0) {
    return null;
  }
  const matched = records.find(
    (entry) =>
      entry.owner.pid === foreground.pid &&
      (entry.owner.name.length === 0 || entry.owner.name === foreground.name)
  );
  return matched ? projectRexResumeRecord(matched) : null;
};

const projectChildRecords = (
  records: readonly z.infer<typeof statusRecordSchema>[],
  ownerPid: number
): z.infer<typeof rexActivityChildRow>[] => {
  const children: z.infer<typeof rexActivityChildRow>[] = [];
  for (const item of records) {
    if (!item.id) {
      continue;
    }
    if (item.owner && item.owner.pid !== ownerPid) {
      continue;
    }
    const childState = canonicalState(item.state);
    if (childState === null) {
      continue;
    }
    children.push({
      attention:
        childState === 'blocked'
          ? (attention.safeParse(item.kind).data ?? null)
          : null,
      id: item.id,
      progress:
        childState === 'working' || childState === 'blocked'
          ? clampProgress(item.progress)
          : null,
      reportedAt: item.updated_at,
      state: childState,
    });
  }
  return children;
};

export const projectRexActivity = (
  pane: z.infer<typeof rexActivityPane>
): z.infer<typeof rexActivityRow> | null => {
  const location = { blockId: pane.block_id, windowId: pane.window_id ?? null };
  if (pane.reported_process_exited) {
    const exitedProvider = matchProviderForExitedPane(pane.records);
    if (exitedProvider === null) {
      return null;
    }
    return {
      ...location,
      attention: null,
      children: [],
      processGeneration: null,
      processPid: null,
      progress: null,
      provider: exitedProvider,
      reportedAt: null,
      resume: null,
      state: 'exited',
    };
  }

  const { foreground } = pane.process;
  if (pane.process.last_exit || !foreground) {
    return null;
  }
  const provider = matchProviderForPane(
    foreground,
    pane.records,
    pane.resume_records
  );
  if (provider === null) {
    return null;
  }

  const rootRecord = pane.records.find((item) => {
    if (item.id || item.owner?.pid !== foreground.pid) {
      return false;
    }
    const itemProvider =
      normalizeProviderName(item.app) ??
      normalizeProviderName(item.effective_app);
    return itemProvider === null || itemProvider === provider;
  });

  const rootState = rootRecord ? canonicalState(rootRecord.state) : null;
  const rootProgress =
    rootState === 'working' || rootState === 'blocked'
      ? clampProgress(rootRecord?.progress)
      : null;

  return {
    ...location,
    attention:
      rootState === 'blocked'
        ? (attention.safeParse(rootRecord?.kind).data ?? null)
        : null,
    children: projectChildRecords(pane.records, foreground.pid),
    processGeneration: pane.process_generation ?? null,
    processPid: foreground.pid,
    progress: rootProgress,
    provider,
    reportedAt: rootRecord?.updated_at ?? null,
    resume: matchingResumeForOwner(pane.resume_records, foreground),
    state: rootState ?? 'unknown',
  };
};
