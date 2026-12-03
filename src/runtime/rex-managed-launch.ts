import { realpathSync, statSync } from 'node:fs';

import { z } from 'zod';

import type {
  ManagedLaunchClient,
  ManagedLaunchTarget,
  RexLaunchWindow,
} from './managed-launch.js';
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
        login = false,
        shell = "none",
        exit = { on_completion = true, quick_exit_threshold_ms = 0 },
      },
    }},
  })
`;

const processScript = `${verifyWorkspace}
  local inventory = rex.call("session.list_blocks", { session_id = expected.session_id })
  for _, block in ipairs(inventory.blocks or {}) do
    if block.block_id == expected.block_id and block.window_id == expected.window_id then
      return rex.call("com.superlogical.terminal.process", {
        session_id = expected.session_id,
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
const processSchema = z.object({
  child: z.object({ cwd: z.string(), pid: z.number().int().positive() }),
  last_exit: z.null().optional(),
});

const resumeArguments = ({ nativeSessionId, provider }: ManagedLaunchTarget) =>
  provider === 'claude'
    ? ['--resume', nativeSessionId]
    : ['resume', '--no-alt-screen', nativeSessionId];

const isCanonicalDirectory = (cwd: string): boolean => {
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
    { maxBuffer: 8192, stderr: 'pipe', stdout: 'pipe', timeout: 1000 }
  );
  if (!process.success) {
    return null;
  }
  const line = process.stdout.toString().trim();
  if (!line.endsWith(` ${resumeArguments(target).join(' ')}`)) {
    return null;
  }
  return line.slice(0, 24).trim() || null;
};

export const createRexManagedLaunchClient = (
  server: string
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
  const inspect = (target: ManagedLaunchTarget, ids: RexLaunchWindow) => {
    const process = processSchema.safeParse(
      run(target, processScript, {
        block_id: ids.blockId,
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
    launch: (target, recordWindow) => {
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
      const window = run(target, launchScript, {
        command: [executable, ...resumeArguments(target)],
        cwd: target.cwd,
        window_label: `dispatch-${target.provider}`,
      });
      if (skippedSchema.safeParse(window).success) {
        return null;
      }
      const created = windowSchema.parse(window);
      const ids = {
        blockId: created.block_ids[0],
        windowId: created.window_id,
      };
      recordWindow(ids);
      const process = inspect(target, ids);
      if (process === null) {
        throw new Error(`Could not verify the process in ${ids.blockId}`);
      }
      return { ...ids, ...process };
    },
    verify: (target, receipt) => {
      if (target.workspace.server !== server) {
        return false;
      }
      const process = inspect(target, receipt);
      return (
        process?.processPid === receipt.processPid &&
        process.processGeneration === receipt.processGeneration
      );
    },
  };
};
