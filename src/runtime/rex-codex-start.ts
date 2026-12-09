import { realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { z } from 'zod';

import { deliverCodexMessage } from '../delivery/codex.js';
import type { IdentityStore } from '../store/identity/store.js';
import { InboxStore } from '../store/inbox/store.js';
import type { ObservationStore } from '../store/observations/store.js';
import type { CodexReadinessSignal, CodexStartClient } from './codex-start.js';
import { waitWithPolling } from './codex-start.js';
import { readBoundedLastAssistantTurn } from './output-visibility.js';
import {
  projectRexResumeRecord,
  rexResumeRecordSchema,
} from './rex-activity.js';
import { createRexInvoker } from './rex-client.js';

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

export const buildActorMcpCodexArgs = (actorMcpBin: string): string[] => {
  const bunBin = process.execPath;
  return [
    '--no-alt-screen',
    '-c',
    `mcp_servers.dispatch_next.command=${JSON.stringify(bunBin)}`,
    '-c',
    `mcp_servers.dispatch_next.args=${JSON.stringify([actorMcpBin])}`,
  ];
};

const findRecentSessionStartInObservations = (
  identity: IdentityStore,
  cwd: string,
  sinceIso: string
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
        metadata_json: string;
      },
      [string]
    >(
      `SELECT captured_at, metadata_json
       FROM observation_events
       WHERE kind = 'native' AND provider = 'codex' AND event_name = 'SessionStart'
         AND captured_at >= ?
       ORDER BY sequence DESC LIMIT 20`
    )
    .all(sinceIso);
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      if (
        typeof meta.session_id === 'string' &&
        (meta.cwd === undefined || meta.cwd === cwd)
      ) {
        return {
          nativeSessionId: meta.session_id,
          source: 'hook_session_start',
          transcriptPath:
            typeof meta.transcript_path === 'string'
              ? meta.transcript_path
              : null,
        };
      }
    } catch {
      // Ignore malformed metadata rows.
    }
  }
  return null;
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
  const actorMcpBin =
    options.actorMcpBin ??
    resolve(join(import.meta.dir, '../../bin/mcp-actor.ts'));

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
    deliverPrompt: async ({ canonicalConversationId, prompt, stationId }) => {
      const inbox = new InboxStore(options.identity);
      const sent = inbox.send({
        activation: 'request_delivery',
        body: prompt,
        idempotencyKey: `cold-start-prompt:${canonicalConversationId}`,
        recipientReference: canonicalConversationId,
        senderActorId: canonicalConversationId,
        stationId,
      });
      if (sent.isErr()) {
        return false;
      }
      const delivered = await deliverCodexMessage({
        codexPath: options.codexPath,
        idempotencyKey: `cold-start-deliver:${canonicalConversationId}`,
        inbox,
        localStationId: stationId,
        messageId: sent.value.id,
      });
      return delivered.isOk() && delivered.value.status === 'accepted_pending';
    },
    readOneshotOutput: ({ transcriptPath }) => {
      if (!transcriptPath) {
        return Promise.resolve(null);
      }
      const turn = readBoundedLastAssistantTurn(transcriptPath);
      return Promise.resolve(turn.isOk() ? turn.value.text : null);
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
      const command = [executable, ...buildActorMcpCodexArgs(actorMcpBin)];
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
          env: {
            DISPATCH_NEXT_LAUNCH_TOKEN: input.launchToken,
            DISPATCH_NEXT_STATION_ID: input.stationId,
          },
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
        layerId: spawned.layer_id ?? null,
        placement: input.placement,
        processGeneration: generation,
        processPid: spawned.pid,
        windowId: spawned.window_id ?? null,
      };
    },
    waitForReadiness: (input) => {
      const startedAt = new Date(Date.now() - 2000).toISOString();
      return waitWithPolling(() => {
        const fromHooks = findRecentSessionStartInObservations(
          options.identity,
          input.cwd,
          startedAt
        );
        if (fromHooks !== null) {
          return fromHooks;
        }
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
          if (!probe.live) {
            return null;
          }
          const isReadyStatus = (probe.status_records ?? []).some(
            (r) => r.state === 'idle' || r.state === 'done'
          );
          for (const rawRecord of probe.resume_records ?? []) {
            const resumeRecord = projectRexResumeRecord(rawRecord);
            if (resumeRecord.corroboratedNativeSessionId !== null) {
              return {
                nativeSessionId: resumeRecord.corroboratedNativeSessionId,
                source: isReadyStatus ? 'osc_7501_and_resume' : 'resume_record',
                transcriptPath: null,
              };
            }
          }
        } catch {
          // Continue polling until deadline.
        }
        return null;
      }, input.timeoutMs);
    },
  };
};
