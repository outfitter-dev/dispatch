import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { z } from 'zod';

import { registerAgent } from '../admin/store.js';
import { deliverCodexMessage } from '../delivery/codex.js';
import { dailyHookFiles } from '../ingress/daily-hook-files.js';
import {
  canonicalHookSourceKey,
  importHookFile,
} from '../ingress/hook-file.js';
import type { IdentityStore } from '../store/identity/store.js';
import { InboxStore } from '../store/inbox/store.js';
import { ObservationStore } from '../store/observations/store.js';
import { readCliVersionSync } from '../versions/probe.js';
import type { CodexReadinessSignal, CodexStartClient } from './codex-start.js';
import { waitWithPolling } from './codex-start.js';
import {
  inspectTerminalScreen,
  readBoundedLastAssistantTurn,
  readLatestActorReply,
} from './output-visibility.js';
import {
  projectRexResumeRecord,
  rexResumeRecordSchema,
} from './rex-activity.js';
import { createRexInvoker } from './rex-client.js';
import type { ResumedWorker } from './rex-managed-launch.js';

const verifyWorkspace = `
  local expected = rex.args
  if rex.call("server.status").instance_id ~= expected.instance_id then
    return { skipped = true }
  end
  rex.call("session.attach", { session_id = expected.session_id })
  local view = rex.call("session.view", { session_id = expected.session_id })
  if view.session_id ~= expected.session_id or view.label ~= expected.label then
    return { skipped = true }
  end
`;

const spawnDetachedScript = `${verifyWorkspace}
  local created, err = rex.call("session.new_block", {
    session_id = expected.session_id,
    flavor = "com.superlogical.terminal.shell",
    label = expected.label_name,
    idempotency_key = expected.idempotency_key,
    options = {
      command = expected.command,
      cwd = expected.cwd,
      env = expected.env,
      login = false,
      shell = "none",
      exit = { on_completion = true, quick_exit_threshold_ms = 0 },
    },
  })
  if err then error(tostring(err)) end
  local proc = rex.call("com.superlogical.terminal.process", {
    session_id = expected.session_id,
    block_id = created.block_id,
    args = {},
  })
  return {
    block_id = created.block_id,
    layer_id = nil,
    pid = proc and proc.child and proc.child.pid or nil,
    window_id = nil,
  }
`;

const spawnFloatScript = `${verifyWorkspace}
  local target_window_id = nil
  for _, win in ipairs(view.windows or {}) do
    if win.window_id == expected.window_id then
      target_window_id = win.window_id
      break
    end
  end
  if not target_window_id then
    if view.active_window_id then
      target_window_id = view.active_window_id
    elseif view.windows and view.windows[1] then
      target_window_id = view.windows[1].window_id
    else
      return { skipped = true }
    end
  end
  local created, err = rex.call("session.new_layer", {
    session_id = expected.session_id,
    window_id = target_window_id,
    bounds = { x = 0.08, y = 0.08, w = 0.84, h = 0.84 },
    focus = false,
    idempotency_key = expected.idempotency_key,
    layout = { block = {
      flavor = "com.superlogical.terminal.shell",
      label = expected.label_name,
      options = {
        command = expected.command,
        cwd = expected.cwd,
        env = expected.env,
        login = false,
        shell = "none",
        exit = { on_completion = true, quick_exit_threshold_ms = 0 },
      },
    }},
  })
  if err then error(tostring(err)) end
  rex.call("session.set_layer_state", {
    session_id = expected.session_id,
    layer_id = created.layer_id,
    state = "minimized",
    focus = false,
  })
  local bid = created.block_ids[1]
  local proc = rex.call("com.superlogical.terminal.process", {
    session_id = expected.session_id,
    block_id = bid,
    args = {},
  })
  return {
    block_id = bid,
    layer_id = created.layer_id,
    pid = proc and proc.child and proc.child.pid or nil,
    window_id = target_window_id,
  }
`;

const spawnWindowScript = `${verifyWorkspace}
  local created, err = rex.call("session.new_window", {
    session_id = expected.session_id,
    window_label = expected.label_name,
    focus = false,
    layout = { block = {
      flavor = "com.superlogical.terminal.shell",
      options = {
        command = expected.command,
        cwd = expected.cwd,
        env = expected.env,
        login = false,
        shell = "none",
        exit = { on_completion = true, quick_exit_threshold_ms = 0 },
      },
    }},
  })
  if err then error(tostring(err)) end
  local bid = created.block_ids[1]
  local proc = rex.call("com.superlogical.terminal.process", {
    session_id = expected.session_id,
    block_id = bid,
    args = {},
  })
  return {
    block_id = bid,
    layer_id = nil,
    pid = proc and proc.child and proc.child.pid or nil,
    window_id = created.window_id,
  }
`;

const probeResumeAndStatusScript = `
  local args = rex.args
  local resolved = rex.call("target.resolve", {
    kinds = { "session" },
    queries = { args.block_id },
  })
  local entry = resolved and resolved.results and resolved.results[1]
  if not entry or entry.status ~= "resolved" or not entry.target or not entry.target.session_id then
    return { live = false }
  end
  local sid = entry.target.session_id
  rex.call("session.attach", { session_id = sid })
  local proc = rex.call("com.superlogical.terminal.process", {
    session_id = sid, block_id = args.block_id, args = {},
  })
  local status = rex.call("com.superlogical.terminal.program_status", {
    session_id = sid, block_id = args.block_id, args = {},
  })
  local resume = rex.call("com.superlogical.terminal.program_resume_records", {
    session_id = sid, block_id = args.block_id, args = {},
  })
  return {
    live = proc ~= nil and proc.last_exit == nil,
    resume_records = resume and resume.records or {},
    status_records = status and status.records or {},
  }
`;

const closeBlockScript = `
  local resolved = rex.call("target.resolve", {
    kinds = { "session" },
    queries = { rex.args.block_id },
  })
  local entry = resolved and resolved.results and resolved.results[1]
  if not entry or entry.status ~= "resolved" or not entry.target or not entry.target.session_id then
    return { closed = false }
  end
  local sid = entry.target.session_id
  rex.call("session.attach", { session_id = sid })
  rex.call("block.close", { session_id = sid, block_id = rex.args.block_id })
  return { closed = true }
`;

const skippedSchema = z.object({ skipped: z.literal(true) });
const spawnedSchema = z.object({
  block_id: z.string().startsWith('block:'),
  layer_id: z.string().startsWith('layer:').nullish(),
  pid: z.number().int().positive(),
  window_id: z.string().startsWith('window:').nullish(),
});
const probeSchema = z.object({
  live: z.boolean(),
  resume_records: z
    .array(rexResumeRecordSchema)
    .or(z.strictObject({}).transform(() => []))
    .optional(),
  status_records: z
    .array(z.looseObject({ state: z.string().optional() }))
    .or(z.strictObject({}).transform(() => []))
    .optional(),
});

const isCanonicalDirectory = (cwd: string): boolean => {
  try {
    return realpathSync(cwd) === cwd && statSync(cwd).isDirectory();
  } catch {
    return false;
  }
};

const defaultActorMcpBin = resolve(
  join(import.meta.dir, '../../bin/mcp-actor.ts')
);

/** Lets the actor connection of a worker find who it acts for. */
const workerPaneEnv = (
  hostId: string,
  launchToken: string,
  databasePath: string | null
): Record<string, string> => ({
  DISPATCH_NEXT_HOST_ID: hostId,
  DISPATCH_NEXT_LAUNCH_TOKEN: launchToken,
  ...(databasePath === null ? {} : { DISPATCH_NEXT_DB: databasePath }),
});

const readProcessStartTime = (pid: number): string | null => {
  const proc = Bun.spawnSync(
    ['/bin/ps', '-ww', '-p', String(pid), '-o', 'lstart='],
    { maxBuffer: 4096, stderr: 'pipe', stdout: 'pipe', timeout: 1000 }
  );
  if (!proc.success) {
    return null;
  }
  const value = proc.stdout.toString().trim();
  return value.length > 0 ? value : null;
};

export const buildActorMcpCodexArgs = (
  actorMcpBin: string,
  databasePath?: string | null
): string[] => {
  const bunBin = process.execPath;
  const args = [
    '--no-alt-screen',
    '-c',
    `mcp_servers.dispatch_next.command=${JSON.stringify(bunBin)}`,
    '-c',
    `mcp_servers.dispatch_next.args=${JSON.stringify([actorMcpBin])}`,
    '-c',
    'mcp_servers.dispatch_next.env_vars=["DISPATCH_NEXT_LAUNCH_TOKEN"]',
  ];
  if (databasePath && databasePath.length > 0) {
    args.push(
      '-c',
      `mcp_servers.dispatch_next.env.DISPATCH_NEXT_DB=${JSON.stringify(databasePath)}`
    );
  }
  return args;
};

/**
 * The command of a worker. The options of its role come first, so that the
 * actor connection Dispatch adds is the last value Codex reads for its keys.
 */
export const buildCodexCommand = (
  executable: string,
  roleArgs: readonly string[] | undefined,
  actorMcpBin: string,
  databasePath?: string | null
): string[] => [
  executable,
  ...(roleArgs ?? []),
  ...buildActorMcpCodexArgs(actorMcpBin, databasePath),
];

const resolveDatabaseFilePath = (identity: IdentityStore): string | null => {
  const rows = identity
    .databaseConnection()
    .query<{ file: string; name: string }, []>('PRAGMA database_list')
    .all();
  const mainDb = rows.find((row) => row.name === 'main');
  if (mainDb !== undefined && mainDb.file.length > 0) {
    return mainDb.file;
  }
  return process.env.DISPATCH_NEXT_DB ?? null;
};

export const resolveHookStateDir = (
  env: Readonly<Record<string, string | undefined>> = process.env
): string => {
  if (env.DISPATCH_HOOK_STATE_DIR) {
    return env.DISPATCH_HOOK_STATE_DIR;
  }
  const stateRoot = env.XDG_STATE_HOME ?? join(homedir(), '.local/state');
  return join(stateRoot, 'dispatch-next/hooks');
};

/** How to resume a worker so that it keeps its role and its actor tools. */
export const resumedCodexWorker = (
  identity: IdentityStore,
  input: Readonly<{
    codexArgs: readonly string[];
    hostId: string;
    launchToken: string;
  }>
): ResumedWorker => {
  const databasePath = resolveDatabaseFilePath(identity);
  return {
    args: [
      ...input.codexArgs,
      ...buildActorMcpCodexArgs(defaultActorMcpBin, databasePath),
    ],
    env: workerPaneEnv(input.hostId, input.launchToken, databasePath),
  };
};

/**
 * Brings the recent Codex hook captures into the observation store so a cold
 * start can read readiness and reply evidence from them.
 */
export const importRecentCodexHooks = (
  observations: ObservationStore,
  hostId: string,
  hookDir: string = resolveHookStateDir()
): void => {
  for (const file of dailyHookFiles(hookDir, new Date())) {
    importHookFile(observations, {
      hostId,
      // The source the worker daemon and waits use, so no reader imports a
      // capture that another one already stored.
      key: canonicalHookSourceKey('codex', file.path, file.day),
      path: file.path,
      profileKey: 'default',
      provider: 'codex',
    });
  }
};

const ensureColdStartSenderConversation = (
  identity: IdentityStore,
  hostId: string,
  parentConversationId?: string
): string | null => {
  if (parentConversationId !== undefined) {
    return parentConversationId;
  }
  const registered = registerAgent(identity, {
    hostId,
    nativeSessionId: '00000000-0000-7000-8000-000000000001',
    profileKey: 'dispatch-operator',
    provider: 'codex',
  });
  return registered.isOk() ? registered.value.canonicalConversationId : null;
};

const findRecentSessionStartInObservations = (
  identity: IdentityStore,
  hostId: string,
  cwd: string,
  sinceIso: string,
  corroboratedNativeId: string | null
): CodexReadinessSignal | null => {
  const database = identity.databaseConnection();
  const table = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'observation_events'"
    )
    .get();
  if (table === null) {
    return null;
  }
  const rows = database
    .query<
      {
        captured_at: string;
        conversation_id: string | null;
        metadata_json: string;
      },
      [string, string]
    >(
      `SELECT e.captured_at, e.conversation_id, e.metadata_json
       FROM observation_events e
       LEFT JOIN conversations c ON c.id = e.conversation_id
       WHERE e.kind = 'native'
         AND e.provider = 'codex'
         AND e.event_name = 'SessionStart'
         AND e.captured_at >= ?
         AND (c.host_id IS NULL OR c.host_id = ?)
       ORDER BY e.sequence DESC LIMIT 20`
    )
    .all(sinceIso, hostId);

  const candidates = new Map<string, CodexReadinessSignal>();
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      if (typeof meta.session_id !== 'string') {
        continue;
      }
      if (meta.cwd !== undefined && meta.cwd !== cwd) {
        continue;
      }
      const alreadyBound =
        row.conversation_id !== null &&
        database
          .query<{ present: number }, [string]>(
            `SELECT 1 AS present FROM runtime_bindings
             WHERE conversation_id = ? AND ended_at IS NULL LIMIT 1`
          )
          .get(row.conversation_id) !== null;
      if (alreadyBound && meta.session_id !== corroboratedNativeId) {
        continue;
      }
      if (!candidates.has(meta.session_id)) {
        candidates.set(meta.session_id, {
          nativeSessionId: meta.session_id,
          source: 'hook_session_start',
          transcriptPath:
            typeof meta.transcript_path === 'string'
              ? meta.transcript_path
              : null,
        });
      }
    } catch {
      // Ignore malformed metadata rows.
    }
  }
  if (corroboratedNativeId !== null) {
    return candidates.get(corroboratedNativeId) ?? null;
  }
  // Fail closed when multiple unbound Codex SessionStart hooks match the same
  // directory window without block-scoped OSC 7577 corroboration.
  if (candidates.size !== 1) {
    return null;
  }
  return [...candidates.values()][0] ?? null;
};

const hasTurnStopSince = (
  identity: IdentityStore,
  conversationId: string,
  sinceIso: string
): boolean => {
  const row = identity
    .databaseConnection()
    .query<{ present: number }, [string, string]>(
      `SELECT 1 AS present FROM observation_events
       WHERE conversation_id = ?
         AND kind = 'native'
         AND event_name IN ('Stop', 'StopFailure')
         AND captured_at >= ?
       LIMIT 1`
    )
    .get(conversationId, sinceIso);
  return row !== null;
};

/** Whether a CLI waits for a person to trust its hooks or its folder. */
export const isWaitingForTrust = (screenText: string): boolean =>
  /Hooks need review|Trust all and continue|Do you trust|Accessing workspace/i.test(
    screenText
  );

export const isCodexInteractivePromptReady = (screenText: string): boolean => {
  if (isWaitingForTrust(screenText)) {
    return false;
  }
  return /[›>]\s*Ask Codex/i.test(screenText);
};

const submitPromptViaRexStdin = (
  server: string,
  sessionId: string,
  blockId: string,
  promptText: string
): boolean => {
  const rexBin = Bun.which('rex');
  if (rexBin === null) {
    return false;
  }
  // Pass prompt via stdin (never argv) so private prompts stay out of ps/cmdline
  // and large prompts avoid Linux MAX_ARG_STRLEN limits. Wrap in bracketed paste
  // (neutralizing any embedded paste-end sequence) so multi-line prompts insert
  // atomically before pressing Enter.
  const sanitized = promptText.replaceAll('\u001B[201~', '');
  const payload = new TextEncoder().encode(
    `\u001B[200~${sanitized}\u001B[201~`
  );
  const sendRes = Bun.spawnSync(
    [
      rexBin,
      '-S',
      server,
      '--autostart=false',
      '--timeout',
      '10s',
      'send',
      '-s',
      sessionId,
      '-b',
      blockId,
    ],
    {
      stderr: 'pipe',
      stdin: payload,
      stdout: 'pipe',
      timeout: 11_000,
    }
  );
  if (!sendRes.success) {
    return false;
  }
  const enterRes = Bun.spawnSync(
    [
      rexBin,
      '-S',
      server,
      '--autostart=false',
      '--timeout',
      '10s',
      'send-key',
      '-s',
      sessionId,
      '-b',
      blockId,
      'enter',
    ],
    {
      stderr: 'pipe',
      stdout: 'pipe',
      timeout: 11_000,
    }
  );
  return enterRes.success;
};

export const createRexCodexStartClient = (
  options: Readonly<{
    actorMcpBin?: string;
    codexPath?: string;
    identity: IdentityStore;
    observations?: ObservationStore;
    server: string;
  }>
): CodexStartClient => {
  const invoke = createRexInvoker(options.server);
  const actorMcpBin = options.actorMcpBin ?? defaultActorMcpBin;
  const observations =
    options.observations ?? new ObservationStore(options.identity);
  const resolvedDbPath = resolveDatabaseFilePath(options.identity);

  return {
    closeBlock: (blockId) => {
      try {
        invoke([
          'do',
          '-e',
          closeBlockScript,
          '--args',
          JSON.stringify({ block_id: blockId }),
          '--json',
        ]);
      } catch {
        // Best-effort block close.
      }
    },
    deliverPrompt: async ({
      canonicalConversationId,
      parentConversationId,
      prompt,
      hostId,
    }) => {
      const senderActorId = ensureColdStartSenderConversation(
        options.identity,
        hostId,
        parentConversationId
      );
      if (senderActorId === null) {
        return false;
      }
      const inbox = new InboxStore(options.identity);
      const sent = inbox.send({
        activation: 'request_delivery',
        body: prompt,
        hostId,
        idempotencyKey: `cold-start-prompt:${canonicalConversationId}`,
        recipientReference: canonicalConversationId,
        senderActorId,
      });
      if (sent.isErr()) {
        return false;
      }
      const delivered = await deliverCodexMessage({
        codexPath: options.codexPath,
        idempotencyKey: `cold-start-deliver:${canonicalConversationId}`,
        inbox,
        localHostId: hostId,
        messageId: sent.value.id,
      });
      return delivered.isOk() && delivered.value.status === 'accepted_pending';
    },
    readOneshotOutput: ({
      blockId,
      canonicalConversationId,
      sinceIso,
      transcriptPath,
      waitMs,
    }) => {
      const startedAt = sinceIso ?? new Date().toISOString();
      const conversation = options.identity.getConversation(
        canonicalConversationId
      );
      const hostId = conversation.isOk() ? conversation.value.hostId : null;
      return waitWithPolling(() => {
        if (hostId !== null) {
          importRecentCodexHooks(observations, hostId);
        }
        const reply = readLatestActorReply(
          options.identity,
          canonicalConversationId
        );
        if (reply.isOk() && reply.value.text !== null) {
          return reply.value.text;
        }
        const stopped = hasTurnStopSince(
          options.identity,
          canonicalConversationId,
          startedAt
        );
        if (!stopped) {
          return null;
        }
        if (transcriptPath) {
          const turn = readBoundedLastAssistantTurn(transcriptPath);
          if (turn.isOk() && turn.value.text !== null) {
            return turn.value.text;
          }
        }
        const screen = inspectTerminalScreen(options.server, blockId, {
          authorizedBlockIds: new Set([blockId]),
          invoke,
        });
        if (screen.isOk() && screen.value.text.trim().length > 0) {
          return screen.value.text;
        }
        return null;
      }, waitMs);
    },
    spawnColdCodex: (input) => {
      if (
        input.workspace.server !== options.server ||
        !isCanonicalDirectory(input.cwd)
      ) {
        return null;
      }
      const executable = options.codexPath ?? Bun.which('codex');
      if (executable === null) {
        return null;
      }
      const cliVersion = readCliVersionSync('codex', executable);
      const command = buildCodexCommand(
        executable,
        input.codexArgs,
        actorMcpBin,
        resolvedDbPath
      );
      const scriptByPlacement = {
        detached: spawnDetachedScript,
        float: spawnFloatScript,
        window: spawnWindowScript,
      } as const;
      const script = scriptByPlacement[input.placement];
      const raw = invoke([
        'do',
        '-e',
        script,
        '--args',
        JSON.stringify({
          command,
          cwd: input.cwd,
          env: workerPaneEnv(input.hostId, input.launchToken, resolvedDbPath),
          idempotency_key: `cold-${input.idempotencyKey}`,
          instance_id: input.workspace.instanceId,
          label: input.workspace.sessionLabel,
          label_name: `dispatch-codex-${input.mode}`,
          session_id: input.workspace.sessionId,
          window_id: input.workspace.starterWindowId,
        }),
        '--json',
      ]);
      if (skippedSchema.safeParse(raw).success) {
        return null;
      }
      const spawned = spawnedSchema.parse(raw);
      const generation = readProcessStartTime(spawned.pid);
      if (generation === null) {
        throw new Error(
          `Could not verify cold-started Codex process in ${spawned.block_id}`
        );
      }
      return {
        blockId: spawned.block_id,
        ...(cliVersion === null ? {} : { cliVersion }),
        layerId: spawned.layer_id ?? null,
        placement: input.placement,
        processGeneration: generation,
        processPid: spawned.pid,
        windowId: spawned.window_id ?? null,
      };
    },
    waitForReadiness: (input) => {
      const startedAt = new Date(Date.now() - 2000).toISOString();
      let promptSubmittedAt: string | undefined;
      const pendingPrompt =
        typeof input.initialPrompt === 'string' &&
        input.initialPrompt.trim().length > 0
          ? input.initialPrompt
          : undefined;

      return waitWithPolling(() => {
        importRecentCodexHooks(observations, input.workspace.hostId);
        let corroboratedNativeId: string | null = null;
        let isReadyStatus = false;
        try {
          const probe = probeSchema.parse(
            invoke([
              'do',
              '-e',
              probeResumeAndStatusScript,
              '--args',
              JSON.stringify({ block_id: input.blockId }),
              '--json',
            ])
          );
          if (probe.live) {
            isReadyStatus = (probe.status_records ?? []).some(
              (r) => r.state === 'idle' || r.state === 'done'
            );
            for (const rawRecord of probe.resume_records ?? []) {
              const resumeRecord = projectRexResumeRecord(rawRecord);
              if (resumeRecord.corroboratedNativeSessionId !== null) {
                corroboratedNativeId = resumeRecord.corroboratedNativeSessionId;
                break;
              }
            }
          }
        } catch {
          // Continue polling with hook observation check.
        }
        const fromHooks = findRecentSessionStartInObservations(
          options.identity,
          input.workspace.hostId,
          input.cwd,
          startedAt,
          corroboratedNativeId
        );
        if (fromHooks !== null) {
          return promptSubmittedAt === undefined
            ? fromHooks
            : { ...fromHooks, initialPromptSubmittedAt: promptSubmittedAt };
        }
        if (corroboratedNativeId !== null) {
          return {
            ...(promptSubmittedAt === undefined
              ? {}
              : { initialPromptSubmittedAt: promptSubmittedAt }),
            nativeSessionId: corroboratedNativeId,
            source: isReadyStatus ? 'osc_7501_and_resume' : 'resume_record',
            transcriptPath: null,
          };
        }
        // Codex v0.175+ defers SessionStart until the first prompt is submitted.
        // Once the interactive prompt is confirmed live (and not blocked on hook/trust
        // review dialogs), deliver the opening prompt over Rex stdin to trigger
        // SessionStart without exposing the prompt on process argv.
        if (pendingPrompt !== undefined && promptSubmittedAt === undefined) {
          const screen = inspectTerminalScreen(options.server, input.blockId, {
            authorizedBlockIds: new Set([input.blockId]),
            invoke,
          });
          if (
            screen.isOk() &&
            isCodexInteractivePromptReady(screen.value.text)
          ) {
            const submittedAt = new Date().toISOString();
            if (
              submitPromptViaRexStdin(
                options.server,
                input.workspace.sessionId,
                input.blockId,
                pendingPrompt
              )
            ) {
              promptSubmittedAt = submittedAt;
              input.onInitialPromptSubmitted?.(submittedAt);
            }
          }
        }
        return null;
      }, input.timeoutMs);
    },
  };
};
