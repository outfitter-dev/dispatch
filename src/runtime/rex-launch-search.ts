import { basename } from 'node:path';

import { z } from 'zod';

import type { FindLaunched, LaunchSearch } from './managed-launch-recovery.js';
import type { ManagedLaunchTarget } from './managed-launch.js';
import { createRexInvoker } from './rex-client.js';
import { readManagedProcessGeneration } from './rex-managed-launch.js';

const inventoryScript = `
  local function call(method, args)
    local result, err = rex.call(method, args or {})
    if err then error(tostring(err)) end
    return result
  end
  local instance = call("server.status").instance_id
  local blocks = {}
  for _, session in ipairs(call("session.list").sessions or {}) do
    call("session.attach", { session_id = session.session_id })
    local listed = call("session.list_blocks", { session_id = session.session_id })
    for _, block in ipairs(listed.blocks or {}) do
      -- Blocks that hold no terminal have no process to ask for.
      local process = rex.call("com.superlogical.terminal.process", {
        session_id = session.session_id,
        block_id = block.block_id,
        args = {},
      })
      blocks[#blocks + 1] = {
        block_id = block.block_id,
        layer_id = block.layer_id,
        process = process,
        window_id = block.window_id,
      }
    end
  end
  return {
    blocks = blocks,
    complete = instance == rex.args.instance_id
      and call("server.status").instance_id == instance,
  }
`;

const inventorySchema = z.object({
  blocks: z
    .array(
      z.object({
        block_id: z.string().startsWith('block:'),
        layer_id: z.string().startsWith('layer:').nullish(),
        process: z
          .object({
            child: z
              .object({
                cwd: z.string().optional(),
                pid: z.number().int().positive(),
              })
              .nullish(),
            last_exit: z.object({ exit_code: z.number().int() }).nullish(),
          })
          .nullish(),
        window_id: z.string().startsWith('window:').nullish(),
      })
    )
    // Lua has one empty table, which arrives as an object.
    .or(z.strictObject({}).transform(() => [])),
  complete: z.boolean(),
});

export type RexLaunchInventory = z.infer<typeof inventorySchema>;

export type RexLaunchSearchOptions = Readonly<{
  inventory: (target: ManagedLaunchTarget) => RexLaunchInventory;
  /** Command lines of all processes on this machine, by process ID. */
  processes: () => ReadonlyMap<number, string>;
  readGeneration: (pid: number, target: ManagedLaunchTarget) => string | null;
}>;

const readInventory = (target: ManagedLaunchTarget): RexLaunchInventory =>
  inventorySchema.parse(
    createRexInvoker(target.workspace.server)([
      'do',
      '-e',
      inventoryScript,
      '--args',
      JSON.stringify({ instance_id: target.workspace.instanceId }),
      '--json',
    ])
  );

const readProcesses = (): ReadonlyMap<number, string> => {
  const listed = Bun.spawnSync(['/bin/ps', '-ww', '-axo', 'pid=,args='], {
    maxBuffer: 16 * 1024 * 1024,
    stderr: 'pipe',
    stdout: 'pipe',
    timeout: 3000,
  });
  if (!listed.success) {
    throw new Error('The processes of this machine could not be listed');
  }
  return new Map(
    listed.stdout
      .toString()
      .split('\n')
      .flatMap((line) => {
        const [, pid, args] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
        return pid === undefined || args === undefined
          ? []
          : [[Number(pid), args] as const];
      })
  );
};

const unclear = (reason: string): LaunchSearch => ({
  found: 'unclear',
  reason,
});

const search = (
  { blockId, otherBlockIds, target }: Parameters<FindLaunched>[0],
  options: RexLaunchSearchOptions
): LaunchSearch => {
  const inventory = options.inventory(target);
  if (!inventory.complete) {
    return unclear('Rex changed while Dispatch looked for the agent');
  }
  const live = inventory.blocks.flatMap((block) =>
    block.process?.child === undefined || block.process.child === null
      ? []
      : [{ ...block, child: block.process.child }]
  );
  const running = live.flatMap((block) => {
    const processGeneration = options.readGeneration(block.child.pid, target);
    return processGeneration === null ? [] : [{ block, processGeneration }];
  });
  const [match] = running;
  if (match !== undefined) {
    const { block, processGeneration } = match;
    return running.length > 1 ||
      block.child.cwd !== target.cwd ||
      (blockId !== null && block.block_id !== blockId)
      ? unclear(
          `its session runs in ${running.map((entry) => entry.block.block_id).join(' and ')}, where Dispatch did not expect it`
        )
      : {
          found: 'process',
          runtime: {
            blockId: block.block_id,
            layerId: block.layer_id ?? null,
            ...(target.placement === undefined
              ? {}
              : { placement: target.placement }),
            processGeneration,
            processPid: block.child.pid,
            windowId: block.window_id ?? null,
          },
        };
  }
  const recorded = inventory.blocks.find((block) => block.block_id === blockId);
  if (
    recorded !== undefined &&
    (recorded.process?.child || !recorded.process?.last_exit)
  ) {
    return unclear(`Dispatch cannot tell what runs in ${recorded.block_id}`);
  }
  // A CLI can replace its command line with its bare name. In the same folder
  // that could be this agent.
  const processes = options.processes();
  const nameless = live.find(
    ({ block_id, child }) =>
      child.cwd === target.cwd &&
      !otherBlockIds.has(block_id) &&
      basename(processes.get(child.pid) ?? target.provider) === target.provider
  );
  if (nameless !== undefined) {
    return unclear(
      `the ${target.provider} in ${nameless.block_id} could be it. End that one, then run this again`
    );
  }
  const elsewhere = [...processes].find(
    ([pid, args]) =>
      pid !== process.pid && args.includes(target.nativeSessionId)
  );
  return elsewhere === undefined
    ? { found: 'nothing' }
    : unclear(`process ${elsewhere[0]} uses its session outside of Rex`);
};

const rexLaunchSearch: RexLaunchSearchOptions = {
  inventory: readInventory,
  processes: readProcesses,
  readGeneration: readManagedProcessGeneration,
};

export const createRexLaunchSearch =
  (options: RexLaunchSearchOptions = rexLaunchSearch): FindLaunched =>
  (input) => {
    try {
      return search(input, options);
    } catch {
      return unclear('Rex could not be searched for the agent');
    }
  };
