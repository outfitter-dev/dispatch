import { z } from 'zod';

import type {
  ManagedReconcileClient,
  ManagedRexBlock,
} from './managed-reconcile.js';
import { createRexInvoker } from './rex-client.js';
import { readManagedProcessGeneration } from './rex-managed-launch.js';

// View revisions fence cross-session window transfers while every session's
// placed and detached blocks are scanned on this one control connection.
const inventoryScript = `
  local function call(method, args)
    local result, err = rex.call(method, args or {})
    if err then error(tostring(err)) end
    return result
  end
  local status = call("server.status")
  if status.instance_id ~= rex.args.instance_id then
    return { instance_id = status.instance_id, complete = false, sessions = {}, blocks = {} }
  end
  local first = call("session.list").sessions or {}
  local revisions, labels, blocks = {}, {}, {}
  for _, session in ipairs(first) do
    local sid = session.session_id
    call("session.attach", { session_id = sid })
    local view = call("session.view", { session_id = sid })
    revisions[sid], labels[sid] = view.revision, session.label
    for _, block in ipairs(call("session.list_blocks", { session_id = sid }).blocks or {}) do
      if block.block_id == rex.args.block_id then
        local entry = {
          block_id = block.block_id,
          process = call("com.superlogical.terminal.process", {
            session_id = sid,
            block_id = block.block_id,
            args = {},
          }),
          session_id = sid,
          window_id = block.window_id,
        }
        blocks[#blocks + 1] = entry
      end
    end
  end
  local complete = true
  for _, session in ipairs(first) do
    local view = call("session.view", { session_id = session.session_id })
    if revisions[session.session_id] ~= view.revision or labels[session.session_id] ~= view.label then complete = false end
  end
  local last = call("session.list").sessions or {}
  if #first ~= #last then complete = false end
  for _, session in ipairs(last) do
    if labels[session.session_id] ~= session.label then complete = false end
  end
  if call("server.status").instance_id ~= status.instance_id then complete = false end
  return { instance_id = status.instance_id, complete = complete, sessions = first, blocks = blocks }
`;

const processSchema = z.object({
  child: z
    .object({ cwd: z.string().optional(), pid: z.number().int().positive() })
    .nullish(),
  last_exit: z.object({ exit_code: z.number().int() }).nullish(),
});
const inventorySchema = z.object({
  blocks: z
    .array(
      z.object({
        block_id: z.string().startsWith('block:'),
        process: processSchema.optional(),
        session_id: z.string().startsWith('session:'),
        window_id: z.string().startsWith('window:').nullish(),
      })
    )
    .or(z.strictObject({}).transform(() => [])),
  complete: z.boolean(),
  instance_id: z.string().min(1),
  sessions: z
    .array(
      z.object({
        label: z.string(),
        session_id: z.string().startsWith('session:'),
      })
    )
    .or(z.strictObject({}).transform(() => [])),
});

export const createRexManagedReconcileClient = (
  server: string
): ManagedReconcileClient => {
  const invoke = createRexInvoker(server);
  return {
    inspect: (target, runtime) => {
      if (target.workspace.server !== server) {
        throw new Error('Managed workspace belongs to another Rex server');
      }
      const inventory = inventorySchema.parse(
        invoke([
          'do',
          '-e',
          inventoryScript,
          '--args',
          JSON.stringify({
            block_id: runtime.blockId,
            instance_id: target.workspace.instanceId,
            session_id: target.workspace.sessionId,
          }),
          '--json',
        ])
      );
      const blocks: ManagedRexBlock[] = inventory.blocks.map((block) => {
        const { process } = block;
        const child = process?.child;
        return {
          blockId: block.block_id,
          process:
            process === undefined
              ? undefined
              : {
                  generation:
                    child?.cwd === target.cwd
                      ? readManagedProcessGeneration(child.pid, target)
                      : null,
                  lastExit: process.last_exit
                    ? { exitCode: process.last_exit.exit_code }
                    : null,
                  pid: child?.pid ?? null,
                },
          sessionId: block.session_id,
          windowId: block.window_id ?? null,
        };
      });
      return {
        blocks,
        complete: inventory.complete,
        instanceId: inventory.instance_id,
        server,
        sessions: inventory.sessions.map((session) => ({
          label: session.label,
          sessionId: session.session_id,
        })),
      };
    },
  };
};
