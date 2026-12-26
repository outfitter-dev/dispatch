import { z } from 'zod';

import {
  projectRexActivity,
  rexActivityPane,
  rexFocusReceipt,
} from './rex-activity.js';
import { createRexInvoker } from './rex-client.js';
import type { OwnedWorkspace } from './rex-workspace.js';

const workspaceScript = `
  local target = rex.args
  local sid = target.session_id
  local server = rex.call("server.status")
  if not server or server.instance_id ~= target.instance_id then
    return { skipped = true }
  end
  local attached = rex.call("session.attach", { session_id = sid })
  local view = attached and rex.call("session.view", { session_id = sid })
  if not view or view.session_id ~= sid or view.label ~= target.label then
    return { skipped = true }
  end
  local inventory = rex.call("session.list_blocks", { session_id = sid })
  if not inventory then return { skipped = true } end

  local function terminal(method, block_id)
    return rex.call("com.superlogical.terminal." .. method, {
      session_id = sid, block_id = block_id, args = {},
    })
  end

  local function is_supported_app(app)
    if not app then return false end
    local lower = string.lower(app)
    return lower == "antigravity" or lower == "codex" or lower == "claude" or lower == "claude-code"
  end

  local function is_supported_process(process, records, resume_records)
    local name = process and process.name
    if name then
      local lower = string.lower(name)
      if lower == "agy" or lower == "agy.exe" or lower:match("^agy%.%d+%.old$")
        or lower == "codex" or lower == "codex.exe"
        or lower == "claude" or lower == "claude.exe" then
        return true
      end
    end
    local pid = process and process.pid
    if pid and records then
      for _, record in ipairs(records) do
        if (record.id == nil or record.id == "") and record.owner and record.owner.pid == pid then
          if is_supported_app(record.app) or is_supported_app(record.effective_app) then
            return true
          end
        end
      end
    end
    if pid and resume_records then
      for _, record in ipairs(resume_records) do
        if record.owner and record.owner.pid == pid
          and (record.owner.name == "" or record.owner.name == name)
          and is_supported_app(record.program) then
          return true
        end
      end
    end
    return false
  end

  local function generation(pid)
    local result = rex.exec({"/bin/ps", "-p", tostring(pid), "-o", "lstart="}, { timeout = 1 })
    if not result or not result.ok then return nil end
    local value = result.stdout:match("^%s*(.-)%s*$")
    if value == "" then return nil end
    return value
  end
`;

const snapshotScript = `${workspaceScript}
  local function reported_owner_exited(records)
    for _, record in ipairs(records) do
      if (record.id == nil or record.id == "")
        and (is_supported_app(record.app) or is_supported_app(record.effective_app))
        and record.owner then
        local pid = record.owner.pid
        if type(pid) ~= "number" or pid < 1 or pid > 2147483647 or pid % 1 ~= 0 then return false end
        local result = rex.exec({"/bin/ps", "-p", tostring(pid), "-o", "pid="}, { timeout = 1 })
        -- A shell or another foreground command can coexist with a suspended
        -- agent. Require the local process lookup to confirm absence.
        return result and result.code == 1 and result.stdout == "" and result.stderr == ""
      end
    end
    return false
  end

  local panes, count, partial = {}, 0, false
  -- Blocks in a window come first, so the limit drops background ones.
  local ordered = {}
  for _, in_window in ipairs({true, false}) do
    for _, block in ipairs(inventory.blocks or {}) do
      if (block.window_id ~= nil) == in_window then ordered[#ordered + 1] = block end
    end
  end
  for _, block in ipairs(ordered) do
    if block.creator_name == "com.superlogical.terminal" then
      count = count + 1
      if count > 32 then partial = true; break end
      local process = terminal("process", block.block_id)
      if not process then partial = true
      else
        local status = terminal("program_status", block.block_id)
        if not status then partial = true end
        local records = status and status.records or {}
        local resume = terminal("program_resume_records", block.block_id)
        local resume_records = resume and resume.records or {}
        local active = not process.last_exit and is_supported_process(process.foreground, records, resume_records)
        local exited = not active and reported_owner_exited(records)
        if active and not resume then partial = true end
        if active or exited then
          panes[#panes + 1] = {
            block_id = block.block_id, window_id = block.window_id,
            process = process, records = records,
            reported_process_exited = exited,
            resume_records = resume_records,
            process_generation = active and generation(process.foreground.pid) or nil,
          }
        end
      end
    end
  end
  local refreshed = rex.call("session.view", { session_id = sid })
  if not refreshed or refreshed.revision ~= view.revision or refreshed.label ~= target.label then
    return { skipped = true }
  end
  return { panes = panes, partial = partial }
`;

const jumpScript = `${workspaceScript}
  for _, block in ipairs(inventory.blocks or {}) do
    if block.block_id == target.block_id and not block.window_id then
      return { windowless = true }
    end
    if block.block_id == target.block_id and block.creator_name == "com.superlogical.terminal" then
      local process = terminal("process", block.block_id)
      local status = terminal("program_status", block.block_id)
      local records = status and status.records or {}
      local resume = terminal("program_resume_records", block.block_id)
      local resume_records = resume and resume.records or {}
      local foreground = process and process.foreground
      if not is_supported_process(foreground, records, resume_records) or process.last_exit or foreground.pid ~= target.pid or generation(foreground.pid) ~= target.generation then
        return { skipped = true }
      end
      local confirmed = terminal("process", block.block_id)
      if not confirmed or confirmed.last_exit or not is_supported_process(confirmed.foreground, records, resume_records) or confirmed.foreground.pid ~= target.pid then
        return { skipped = true }
      end
      local focused = rex.call("session.focus_block", { session_id = sid, block_id = block.block_id })
      if not focused then return { skipped = true } end
      local current = rex.call("session.view", { session_id = sid })
      for _, window in ipairs(current and current.windows or {}) do
        if window.window_id == current.active_window_id and window.focused_block_id == block.block_id then
          return { blockId = block.block_id, windowId = window.window_id }
        end
      end
      error("Could not verify focus on the agent pane")
    end
  end
  return { skipped = true }
`;

const skipped = z.object({ skipped: z.literal(true) });
const inBackground = z.object({ windowless: z.literal(true) });
const snapshot = z.object({
  panes: z.array(rexActivityPane).or(z.strictObject({}).transform(() => [])),
  partial: z.boolean(),
});

export const createRexActivityClient = (workspace: OwnedWorkspace) => {
  const invoke = createRexInvoker(workspace.server);
  const run = (script: string, args: object = {}) =>
    invoke([
      'do',
      '-e',
      script,
      '--args',
      JSON.stringify({
        ...args,
        instance_id: workspace.instanceId,
        label: workspace.sessionLabel,
        session_id: workspace.sessionId,
      }),
      '--json',
    ]);
  return {
    activity: () => {
      const response = run(snapshotScript);
      if (skipped.safeParse(response).success) {
        return null;
      }
      const { panes, partial } = snapshot.parse(response);
      const agents = panes
        .map(projectRexActivity)
        .filter((row) => row !== null);
      return { agents, partial };
    },
    jump: (input: {
      blockId: string;
      processGeneration: string;
      processPid: number;
    }) => {
      const response = run(jumpScript, {
        block_id: input.blockId,
        generation: input.processGeneration,
        pid: input.processPid,
      });
      if (skipped.safeParse(response).success) {
        return null;
      }
      return inBackground.safeParse(response).success
        ? 'windowless'
        : rexFocusReceipt.parse(response);
    },
  };
};
