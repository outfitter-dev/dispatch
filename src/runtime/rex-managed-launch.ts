import { realpathSync, statSync } from 'node:fs';

import { z } from 'zod';

import type {
  ManagedLaunchClient,
  ManagedLaunchTarget,
  RexLaunchWindow,
} from './managed-launch.js';
import { createRexInvoker } from './rex-client.js';
import { readCliVersionSync } from '../versions/probe.js';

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

const launchScript = `${verifyWorkspace}
  return rex.call("session.new_window", {
    session_id = expected.session_id,
    window_label = expected.window_label,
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
`;

const launchDetachedScript = `${verifyWorkspace}
  local created, err = rex.call("session.new_block", {
    session_id = expected.session_id,
    flavor = "com.superlogical.terminal.shell",
    label = expected.window_label,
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
  return { block_id = created.block_id }
`;

const launchFloatScript = `${verifyWorkspace}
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
      label = expected.window_label,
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
  -- Preserve and return the creation receipt even if a fast-exiting process
  -- already closed its floating layer before minimization runs.
  local _, min_err = rex.call("session.set_layer_state", {
    session_id = expected.session_id,
    layer_id = created.layer_id,
    state = "minimized",
    focus = false,
  })
  return {
    block_ids = created.block_ids,
    layer_id = created.layer_id,
    minimized = (min_err == nil),
    window_id = target_window_id,
  }
`;

const processScript = `${verifyWorkspace}
  local inventory = rex.call("session.list_blocks", { session_id = expected.session_id })
  for _, block in ipairs(inventory.blocks or {}) do
    local window_matches = (not expected.match_placement)
      or (expected.window_id == nil and block.window_id == nil)
      or (expected.window_id ~= nil and block.window_id == expected.window_id)
    if block.block_id == expected.block_id and window_matches then
      return rex.call("com.superlogical.terminal.process", {
        session_id = expected.session_id,
        block_id = expected.block_id,
        args = {},
      })
    end
  end
  if not expected.match_placement then
    local resolved, resolve_err = rex.call("target.resolve", {
      kinds = { "session" },
      queries = { expected.block_id },
    })
    local entry = (not resolve_err) and resolved and resolved.results and resolved.results[1]
    if entry and entry.status == "resolved" and entry.target and entry.target.session_id then
      local live_sid = entry.target.session_id
      rex.call("session.attach", { session_id = live_sid })
      return rex.call("com.superlogical.terminal.process", {
        session_id = live_sid,
        block_id = expected.block_id,
        args = {},
      })
    end
  end
  return { skipped = true }
`;

const skippedSchema = z.object({ skipped: z.literal(true) });
const windowSchema = z.object({
  block_ids: z.tuple([z.string().startsWith('block:')]),
  window_id: z.string().startsWith('window:'),
});
const detachedSchema = z.object({
  block_id: z.string().startsWith('block:'),
});
const floatSchema = z.object({
  block_ids: z.tuple([z.string().startsWith('block:')]),
  layer_id: z.string().startsWith('layer:'),
  window_id: z.string().startsWith('window:'),
});
const processSchema = z.object({
  child: z.object({ cwd: z.string(), pid: z.number().int().positive() }),
  last_exit: z.null().optional(),
});

const resumeArguments = ({ nativeSessionId, provider }: ManagedLaunchTarget) =>
  provider === 'claude'
    ? ['--resume', nativeSessionId]
    : ['resume', '--no-alt-screen', nativeSessionId];

export const isCanonicalDirectory = (cwd: string): boolean => {
  try {
    return realpathSync(cwd) === cwd && statSync(cwd).isDirectory();
  } catch {
    return false;
  }
};

// Combine the host process start time with the exact Rex block tuple. A PID by
// itself can point at a different process after the original child exits.
export const readManagedProcessGeneration = (
  pid: number,
  target: ManagedLaunchTarget
): string | null => {
  const process = Bun.spawnSync(
    ['/bin/ps', '-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'args='],
    {
      // The options of a worker's role can be long.
      maxBuffer: 1024 * 1024,
      stderr: 'pipe',
      stdout: 'pipe',
      timeout: 1000,
    }
  );
  if (!process.success) {
    return null;
  }
  const line = process.stdout.toString().trim();
  if (target.launchKind === 'cold_start') {
    if (
      !line.includes('codex') ||
      !line.includes('--no-alt-screen') ||
      !line.includes('mcp_servers.dispatch_next.')
    ) {
      return null;
    }
  } else if (!line.endsWith(` ${resumeArguments(target).join(' ')}`)) {
    return null;
  }
  return line.slice(0, 24).trim() || null;
};

/** What a worker that Dispatch started needs again when it is resumed. */
export type ResumedWorker = Readonly<{
  /** Options that go before `resume`. */
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}>;

export const createRexManagedLaunchClient = (
  server: string,
  worker: ResumedWorker | null = null
): ManagedLaunchClient => {
  const invoke = createRexInvoker(server);
  const run = (
    target: ManagedLaunchTarget,
    script: string,
    args: object
  ): unknown =>
    invoke([
      'do',
      '-e',
      script,
      '--args',
      JSON.stringify({
        ...args,
        instance_id: target.workspace.instanceId,
        label: target.workspace.sessionLabel,
        session_id: target.workspace.sessionId,
      }),
      '--json',
    ]);
  const inspect = (
    target: ManagedLaunchTarget,
    ids: RexLaunchWindow,
    matchPlacement: boolean
  ) => {
    const process = processSchema.safeParse(
      run(target, processScript, {
        block_id: ids.blockId,
        match_placement: matchPlacement,
        window_id: ids.windowId,
      })
    );
    if (!process.success || process.data.child.cwd !== target.cwd) {
      return null;
    }
    const { pid } = process.data.child;
    const generation = readManagedProcessGeneration(pid, target);
    return generation === null
      ? null
      : { processGeneration: generation, processPid: pid };
  };
  return {
    launch: (target, recordWindow, attemptKey) => {
      if (
        target.workspace.server !== server ||
        !isCanonicalDirectory(target.cwd)
      ) {
        return null;
      }
      const executable = Bun.which(target.provider);
      if (executable === null) {
        return null;
      }
      const cliVersion = readCliVersionSync(target.provider, executable);
      const placement = target.placement ?? 'window';
      const command = [
        executable,
        ...(worker?.args ?? []),
        ...resumeArguments(target),
      ];
      const windowLabel = `dispatch-${target.provider}`;
      // Rex answers a known key with the block it made then, also when that is
      // gone, so each attempt needs a key of its own.
      const idempotencyKey = `launch-${new Bun.CryptoHasher('sha256')
        .update(
          `${target.canonicalConversationId}:${target.generation}:${attemptKey}`
        )
        .digest('hex')}`;

      let ids: RexLaunchWindow;
      if (placement === 'detached') {
        const detached = run(target, launchDetachedScript, {
          command,
          cwd: target.cwd,
          env: worker?.env,
          idempotency_key: idempotencyKey,
          window_label: windowLabel,
        });
        if (skippedSchema.safeParse(detached).success) {
          return null;
        }
        const created = detachedSchema.parse(detached);
        ids = {
          blockId: created.block_id,
          layerId: null,
          placement: 'detached',
          windowId: null,
        };
      } else if (placement === 'float') {
        const floated = run(target, launchFloatScript, {
          command,
          cwd: target.cwd,
          env: worker?.env,
          idempotency_key: idempotencyKey,
          window_id: target.workspace.starterWindowId,
          window_label: windowLabel,
        });
        if (skippedSchema.safeParse(floated).success) {
          return null;
        }
        const created = floatSchema.parse(floated);
        ids = {
          blockId: created.block_ids[0],
          layerId: created.layer_id,
          placement: 'float',
          windowId: created.window_id,
        };
      } else {
        const window = run(target, launchScript, {
          command,
          cwd: target.cwd,
          env: worker?.env,
          window_label: windowLabel,
        });
        if (skippedSchema.safeParse(window).success) {
          return null;
        }
        const created = windowSchema.parse(window);
        ids = {
          blockId: created.block_ids[0],
          windowId: created.window_id,
        };
      }
      recordWindow({
        ...ids,
        ...(cliVersion === null ? {} : { cliVersion }),
      });
      const process = inspect(target, ids, true);
      if (process === null) {
        throw new Error(`Could not verify the process in ${ids.blockId}`);
      }
      return {
        ...ids,
        ...process,
        ...(cliVersion === null ? {} : { cliVersion }),
      };
    },
    verify: (target, receipt) => {
      if (target.workspace.server !== server) {
        return false;
      }
      // Replays verify by stable block and process identity so attaching or
      // transferring a live detached/managed block preserves receipt recovery.
      const process = inspect(target, receipt, false);
      return (
        process?.processPid === receipt.processPid &&
        process.processGeneration === receipt.processGeneration
      );
    },
  };
};
