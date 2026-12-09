-- Dispatch — Amber Plugin for Rex Command Palette Actions (DIS-151 / DIS-163)
--
-- Install via Amber in ~/.config/rex/init.lua:
--   { "outfitter-dev/dispatch", main = "dispatch", opts = {} }
--
-- Or load locally during development:
--   { "outfitter-dev/dispatch", path = "/absolute/path/to/dispatch-next", main = "dispatch", opts = {} }
--
-- Zero side effects on `require("dispatch")`; call `M.setup(opts, ctx)` to
-- register the 7 Rex-legal `dispatch_*` actions. Safe to call repeatedly across
-- `rex config check` and `rex config reload`.
--
-- Rex 1.0.1 naming note:
-- Custom `rex.action` names must match `[a-z0-9_]+` (dotted names such as
-- `dispatch.list` are reserved by Rex for client/block actions and rejected
-- by `rex config check`). Each action below uses the Rex-legal `dispatch_*`
-- name and documents its canonical Dispatch catalog ID (`dispatch.*`).

local M = {}

local configured_opts = {}
local configured_ctx = nil
local registered_rex = nil

local function copy_array(list)
  local out = {}
  for i, item in ipairs(list) do
    out[i] = item
  end
  return out
end

local function copy_table(tbl)
  local out = {}
  for k, v in pairs(tbl) do
    out[k] = v
  end
  return out
end

local function trim(text)
  if type(text) ~= "string" then
    return ""
  end
  return (text:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function append_all(dst, src)
  for _, item in ipairs(src) do
    dst[#dst + 1] = item
  end
end

local function resolve_config(opts, ctx)
  local cfg = type(opts) == "table" and opts or {}
  local bun_bin = cfg.bun_bin or os.getenv("DISPATCH_BUN_BIN") or "bun"
  local repo_dir = cfg.repo_dir or os.getenv("DISPATCH_REPO_DIR")
  local dispatch_cmd = cfg.dispatch_bin
  if type(dispatch_cmd) == "string" and #trim(dispatch_cmd) > 0 then
    dispatch_cmd = { trim(dispatch_cmd) }
  elseif type(dispatch_cmd) == "table" and #dispatch_cmd > 0 then
    dispatch_cmd = copy_array(dispatch_cmd)
  elseif type(repo_dir) == "string" and #trim(repo_dir) > 0 then
    dispatch_cmd = { bun_bin, trim(repo_dir) .. "/bin/cli.ts" }
  else
    local env_bin = os.getenv("DISPATCH_BIN")
    if type(env_bin) == "string" and #trim(env_bin) > 0 then
      dispatch_cmd = { trim(env_bin) }
    else
      dispatch_cmd = { "dispatch" }
    end
  end

  local tui_bin = nil
  if type(cfg.tui_bin) == "string" and #trim(cfg.tui_bin) > 0 then
    tui_bin = trim(cfg.tui_bin)
  end

  local float_bounds = type(cfg.float_bounds) == "table"
      and copy_table(cfg.float_bounds)
    or { x = 0.08, y = 0.08, w = 0.84, h = 0.84 }

  return {
    actor_id = cfg.actor_id or os.getenv("DISPATCH_ACTOR_ID"),
    attention_label = cfg.attention_label or "dispatch-attention-queue",
    bun_bin = bun_bin,
    db_path = cfg.db_path or os.getenv("DISPATCH_DB_PATH") or os.getenv("DISPATCH_NEXT_DB"),
    dispatch_cmd = dispatch_cmd,
    float_bounds = float_bounds,
    host_id = cfg.host_id or cfg.station_id or os.getenv("DISPATCH_HOST_ID") or os.getenv("DISPATCH_STATION_ID"),
    module_dir = type(ctx) == "table" and ctx.module_dir or nil,
    operator_reference = cfg.operator_reference or "rex-palette",
    plugin_dir = type(ctx) == "table" and ctx.dir or nil,
    repo_dir = repo_dir,
    server = cfg.server or os.getenv("DISPATCH_REX_SERVER") or os.getenv("REX_SERVER"),
    timeout_seconds = cfg.timeout_seconds or 15,
    tui_bin = tui_bin,
  }
end

local function build_dispatch_argv(cfg, subargs)
  local argv = {}
  if cfg.db_path and #cfg.db_path > 0 then
    argv[#argv + 1] = "/usr/bin/env"
    argv[#argv + 1] = "DISPATCH_NEXT_DB=" .. cfg.db_path
  end
  append_all(argv, cfg.dispatch_cmd)
  append_all(argv, subargs)
  return argv
end

local function build_dashboard_argv(cfg, dashboard_args)
  if cfg.tui_bin then
    local argv = {}
    if cfg.db_path and #cfg.db_path > 0 then
      argv[#argv + 1] = "/usr/bin/env"
      argv[#argv + 1] = "DISPATCH_NEXT_DB=" .. cfg.db_path
    end
    argv[#argv + 1] = cfg.bun_bin
    argv[#argv + 1] = cfg.tui_bin
    argv[#argv + 1] = "toggle-dashboard"
    append_all(argv, dashboard_args)
    return argv
  end
  local subargs = { "dashboard" }
  append_all(subargs, dashboard_args)
  return build_dispatch_argv(cfg, subargs)
end

-- Run a command on the session host via `rex.exec.session` when available,
-- falling back cleanly to local `rex.exec`.
local function run_command(ctx, argv, timeout_seconds)
  local timeout = timeout_seconds or 15
  if rex.exec and rex.exec.session and ctx and ctx.session_id then
    local session_opts = { timeout = timeout }
    if ctx.block_id then
      session_opts.block = ctx.block_id
    end
    local res, err = rex.exec.session(argv, session_opts)
    if res ~= nil then
      return {
        code = res.code,
        ok = res.ok == true,
        output = res.output or "",
        timed_out = res.timed_out == true,
        transport = "rex.exec.session",
      }
    end
    -- Fall back to rex.exec when the session host cannot spawn a helper block.
    local fallback, fallback_err = rex.exec(argv, { timeout = timeout })
    if fallback ~= nil then
      return {
        code = fallback.code,
        ok = fallback.ok == true,
        output = fallback.stdout or "",
        stderr = fallback.stderr or "",
        timed_out = fallback.timed_out == true,
        transport = "rex.exec",
      }
    end
    return nil, fallback_err or err
  end

  local res, err = rex.exec(argv, { timeout = timeout })
  if res == nil then
    return nil, err
  end
  return {
    code = res.code,
    ok = res.ok == true,
    output = res.stdout or "",
    stderr = res.stderr or "",
    timed_out = res.timed_out == true,
    transport = "rex.exec",
  }
end

local function parse_json_output(output)
  local cleaned = trim(output)
  if #cleaned == 0 then
    return nil
  end
  local decoded = rex.json.decode(cleaned)
  if decoded ~= nil then
    return decoded
  end
  -- `rex.exec.session` runs inside a terminal; extract the trailing JSON payload if present.
  local start_idx = cleaned:find("{", 1, true)
  if start_idx then
    local candidate = cleaned:sub(start_idx)
    local parsed = rex.json.decode(candidate)
    if parsed ~= nil then
      return parsed
    end
  end
  return nil
end

local function build_idempotency_key(prefix)
  return prefix .. "-" .. tostring(os.time()) .. "-" .. tostring(math.random(100000, 999999))
end

local function find_block_location(view, block_id)
  if type(view) ~= "table" then
    return nil
  end
  for _, win in ipairs(view.windows or {}) do
    for _, layer in ipairs(win.layers or {}) do
      for _, blk in ipairs(layer.blocks or {}) do
        if blk.block_id == block_id then
          return {
            kind = layer.kind or "tiled",
            layer_id = layer.layer_id,
            state = layer.state or "normal",
            window_id = win.window_id,
          }
        end
      end
    end
  end
  return nil
end

local function find_placed_anchor(blocks, preferred_block_id, exclude_block_id)
  local fallback = nil
  for _, blk in ipairs(blocks or {}) do
    if blk.block_id ~= exclude_block_id and blk.placement == "placed" and blk.window_id ~= nil then
      if preferred_block_id and blk.block_id == preferred_block_id then
        return blk.block_id
      end
      if not fallback then
        fallback = blk.block_id
      end
    end
  end
  return fallback
end

local function read_block_status_tag(block_id)
  local handle = rex.block(block_id, "com.superlogical.terminal")
  if handle == nil then
    return nil
  end
  local status = handle:program_status{}
  if type(status) ~= "table" or type(status.records) ~= "table" then
    return nil
  end
  local first = status.records[1]
  if type(first) ~= "table" then
    return nil
  end
  return first.state
end

local function collect_workers(ctx, cfg)
  local workers = {}
  local seen_ids = {}

  -- 1. Try Dispatch CLI agent inventory first so canonical conversation IDs and labels lead.
  local list_res = run_command(ctx, build_dispatch_argv(cfg, { "agent", "list" }), cfg.timeout_seconds)
  if list_res and list_res.ok then
    local decoded = parse_json_output(list_res.output)
    local agents = type(decoded) == "table" and decoded.agents or nil
    if type(agents) == "table" then
      for _, agent in ipairs(agents) do
        local binding = agent.runtimeBinding or agent.binding
        local block_id = (binding and binding.rexBlockId) or agent.rexBlockId
        local session_id = (binding and binding.rexSessionId) or agent.rexSessionId
        local instance_id = (binding and binding.rexInstanceId) or agent.rexInstanceId
        local host_id = agent.hostId or cfg.host_id
        local agent_id = agent.id or agent.canonicalConversationId or block_id
        if agent_id and not seen_ids[agent_id] then
          seen_ids[agent_id] = true
          if block_id then
            seen_ids[block_id] = true
          end
          local provider = agent.provider or "agent"
          local title = agent.alias or agent.label or agent_id
          local subtitle_parts = { provider }
          if agent.status then
            subtitle_parts[#subtitle_parts + 1] = tostring(agent.status)
          end
          if block_id then
            subtitle_parts[#subtitle_parts + 1] = tostring(block_id)
          end
          workers[#workers + 1] = {
            agent_id = agent_id,
            block_id = block_id,
            detail = agent.status or (block_id and "live" or "registered"),
            host_id = host_id,
            icon = "terminal",
            id = block_id or agent_id,
            instance_id = instance_id,
            placement = block_id and "live" or "registered",
            session_id = session_id,
            subtitle = table.concat(subtitle_parts, " · "),
            title = tostring(title),
          }
        end
      end
    end
  end

  -- 2. Include live blocks in the current Rex session (detached, floating, or tiled).
  local blocks_res = rex.session.list_blocks{}
  local view = rex.session.view{}
  if type(blocks_res) == "table" and type(blocks_res.blocks) == "table" then
    for _, blk in ipairs(blocks_res.blocks) do
      if blk.block_id and not seen_ids[blk.block_id] then
        seen_ids[blk.block_id] = true
        local loc = find_block_location(view, blk.block_id)
        local placement = "detached"
        if loc then
          placement = loc.kind == "floating" and ("floating:" .. loc.state) or "tiled"
        end
        local state_tag = read_block_status_tag(blk.block_id)
        local detail = state_tag or placement
        workers[#workers + 1] = {
          agent_id = nil,
          block_id = blk.block_id,
          detail = detail,
          icon = "terminal",
          id = blk.block_id,
          placement = placement,
          subtitle = blk.block_id .. " · " .. placement,
          title = (blk.label and #blk.label > 0) and blk.label or blk.block_id,
        }
      end
    end
  end

  return workers
end

local function find_worker_by_id(workers, target_id)
  for _, worker in ipairs(workers) do
    if worker.id == target_id or worker.block_id == target_id or worker.agent_id == target_id then
      return worker
    end
  end
  return nil
end

local function workers_to_pick_items(workers, filter_fn)
  local items = {}
  for _, worker in ipairs(workers) do
    if filter_fn == nil or filter_fn(worker) then
      items[#items + 1] = {
        detail = worker.detail,
        icon = worker.icon or "terminal",
        id = worker.id,
        subtitle = worker.subtitle,
        title = worker.title,
      }
    end
  end
  return items
end

-- Broadcasts `rex.ui.pick` to all eligible connected Rex apps (Mac/iOS);
-- first answer or cancellation settles everywhere. Must be called directly
-- (never wrapped in pcall/xpcall).
local function pick_worker(title, placeholder, workers, filter_fn)
  local items = workers_to_pick_items(workers, filter_fn)
  if #items == 0 then
    return nil, "empty"
  end
  local chosen, why, detail = rex.ui.pick{
    confirm = "Select",
    items = items,
    placeholder = placeholder,
    title = title,
  }
  if chosen == nil then
    return nil, why or "cancelled", detail
  end
  return find_worker_by_id(workers, chosen), nil, nil
end

local function float_or_toggle_block(ctx, cfg, block_id, desired_state)
  local view, view_err = rex.session.view{}
  if view_err ~= nil then
    error(view_err, 0)
  end
  local loc = find_block_location(view, block_id)
  if loc and loc.kind == "floating" then
    local next_state = desired_state or "toggle"
    if next_state == "toggle" then
      next_state = (loc.state == "minimized") and "normal" or "minimized"
    end
    local _, state_err = rex.session.set_layer_state{
      focus = (next_state == "normal"),
      layer_id = loc.layer_id,
      state = next_state,
    }
    if state_err ~= nil then
      error(state_err, 0)
    end
    return {
      action = (next_state == "minimized") and "minimized" or "floated",
      block_id = block_id,
      layer_id = loc.layer_id,
      layer_state = next_state,
    }
  end

  local blocks_res, list_err = rex.session.list_blocks{}
  if list_err ~= nil then
    error(list_err, 0)
  end
  if not loc then
    local anchor_id = find_placed_anchor(blocks_res.blocks, ctx.block_id, block_id)
    if not anchor_id then
      error("No placed anchor block available to float detached block " .. block_id, 0)
    end
    local _, move_err = rex.session.move_block{
      anchor_block_id = anchor_id,
      block_id = block_id,
      direction = "horizontal",
      ratio = 0.5,
      side = "after",
    }
    if move_err ~= nil then
      error(move_err, 0)
    end
  end

  local floated, float_err = rex.session.float_block{
    block_id = block_id,
    bounds = cfg.float_bounds,
  }
  if float_err ~= nil then
    error(float_err, 0)
  end
  local final_state = "normal"
  if desired_state == "minimized" then
    local _, min_err = rex.session.set_layer_state{
      focus = false,
      layer_id = floated.layer_id,
      state = "minimized",
    }
    if min_err ~= nil then
      error(min_err, 0)
    end
    final_state = "minimized"
  else
    rex.session.focus_block{ block_id = block_id }
  end
  return {
    action = (final_state == "minimized") and "minimized" or "floated",
    block_id = block_id,
    layer_id = floated.layer_id,
    layer_state = final_state,
  }
end

local function attach_block_split(ctx, block_id)
  local blocks_res, list_err = rex.session.list_blocks{}
  if list_err ~= nil then
    error(list_err, 0)
  end
  local anchor_id = find_placed_anchor(blocks_res.blocks, ctx.block_id, block_id)
  if not anchor_id then
    error("No placed anchor block available for split attachment", 0)
  end
  local _, move_err = rex.session.move_block{
    anchor_block_id = anchor_id,
    block_id = block_id,
    direction = "horizontal",
    ratio = 0.5,
    side = "after",
  }
  if move_err ~= nil then
    error(move_err, 0)
  end
  rex.session.focus_block{ block_id = block_id }
  return {
    action = "split",
    anchor_block_id = anchor_id,
    block_id = block_id,
  }
end

local function notify_client_session_select(ctx, session_id)
  if not ctx or not ctx.client_id or not session_id then
    return
  end
  -- Single-shot best-effort client surfacing; never retry on timeout.
  rex.client.perform{
    action = "session.select",
    args = { session_id = session_id },
    client_id = ctx.client_id,
    session_id = session_id,
    timeout_ms = 2000,
  }
end

local function resolve_live_process_identity(ctx, block_id, session_id)
  local proc_args = { block_id = block_id }
  if session_id and #session_id > 0 then
    proc_args.session_id = session_id
  end
  local proc_res = rex.block.call("com.superlogical.terminal", "process", proc_args)
  if type(proc_res) ~= "table" or type(proc_res.child) ~= "table" or type(proc_res.child.pid) ~= "number" then
    return nil, nil, "Unable to read live process PID for block " .. tostring(block_id)
  end
  local pid = math.floor(proc_res.child.pid)
  if pid <= 0 then
    return nil, nil, "Invalid live process PID for block " .. tostring(block_id)
  end
  local ps_res, ps_err = run_command(ctx, { "/bin/ps", "-ww", "-p", tostring(pid), "-o", "lstart=" }, 5)
  if ps_res == nil or not ps_res.ok then
    return nil, nil, "Unable to read process generation for PID " .. tostring(pid) .. ": " .. tostring(ps_err or (ps_res and ps_res.output))
  end
  local generation = trim(ps_res.output)
  if #generation == 0 then
    return nil, nil, "Empty process generation for PID " .. tostring(pid)
  end
  return pid, generation, nil
end

local function current_config()
  return resolve_config(configured_opts, configured_ctx)
end

--- Configure and register all 7 Dispatch command-palette actions in Rex.
--- Safe and idempotent across repeated calls (`rex config check`, `rex config reload`).
---@param opts? table
---@param ctx? table
function M.setup(opts, ctx)
  if opts ~= nil and type(opts) ~= "table" then
    error("dispatch.setup: opts must be a table or nil", 0)
  end
  configured_opts = opts and copy_table(opts) or {}
  if type(configured_opts.dispatch_bin) == "table" then
    configured_opts.dispatch_bin = copy_array(configured_opts.dispatch_bin)
  end
  if type(configured_opts.float_bounds) == "table" then
    configured_opts.float_bounds = copy_table(configured_opts.float_bounds)
  end
  configured_ctx = type(ctx) == "table" and copy_table(ctx) or nil

  if registered_rex == rex then
    return M
  end

  -- 1. dispatch.list -> rex.action "dispatch_list"
  rex.action{
    args = { block_id = "string?" },
    category = "Dispatch",
    description = "List active Dispatch workers and jump to or float-toggle the selected block (catalog: dispatch.list)",
    keywords = "dispatch list workers agents float jump",
    name = "dispatch_list",
    run = function(ctx, args)
      local cfg = current_config()
      local target_block_id = args.block_id
      if not target_block_id then
        local workers = collect_workers(ctx, cfg)
        local worker, why, detail = pick_worker(
          "Dispatch: Active Workers",
          "Filter active Dispatch workers...",
          workers,
          function(w) return w.block_id ~= nil end
        )
        if worker == nil then
          return { action = "dispatch.list", cancelled = (why == "cancelled"), reason = why, detail = detail }
        end
        target_block_id = worker.block_id
      end
      local result = float_or_toggle_block(ctx, cfg, target_block_id, "toggle")
      if result.action == "floated" then
        notify_client_session_select(ctx, ctx.session_id)
      end
      result.catalog_id = "dispatch.list"
      return result
    end,
    title = "Dispatch: List Active Workers",
  }

  -- 2. dispatch.toggle_float -> rex.action "dispatch_toggle_float"
  rex.action{
    args = { block_id = "string?", state = "string?" },
    category = "Dispatch",
    description = "Pick a Dispatch worker and toggle its floating layer between normal and minimized (catalog: dispatch.toggle_float)",
    keywords = "dispatch float toggle minimize restore worker",
    name = "dispatch_toggle_float",
    run = function(ctx, args)
      local cfg = current_config()
      local target_block_id = args.block_id
      if not target_block_id then
        local workers = collect_workers(ctx, cfg)
        local worker, why, detail = pick_worker(
          "Dispatch: Toggle Worker Float",
          "Select a worker to float or minimize...",
          workers,
          function(w) return w.block_id ~= nil end
        )
        if worker == nil then
          return { action = "dispatch.toggle_float", cancelled = (why == "cancelled"), reason = why, detail = detail }
        end
        target_block_id = worker.block_id
      end
      local desired = args.state or "toggle"
      local result = float_or_toggle_block(ctx, cfg, target_block_id, desired)
      result.catalog_id = "dispatch.toggle_float"
      return result
    end,
    title = "Dispatch: Toggle Worker Float",
  }

  -- 3. dispatch.attach -> rex.action "dispatch_attach"
  rex.action{
    args = { block_id = "string?", mode = "string?" },
    category = "Dispatch",
    description = "Pick a detached or floating Dispatch worker and attach it as a float or split (catalog: dispatch.attach)",
    keywords = "dispatch attach detached float split pane worker",
    name = "dispatch_attach",
    run = function(ctx, args)
      local cfg = current_config()
      local target_block_id = args.block_id
      if not target_block_id then
        local workers = collect_workers(ctx, cfg)
        local worker, why, detail = pick_worker(
          "Dispatch: Attach Worker",
          "Select a detached or floating worker...",
          workers,
          function(w)
            return w.block_id ~= nil and (w.placement == "detached" or w.placement:sub(1, 8) == "floating" or w.placement == "live")
          end
        )
        if worker == nil then
          return { action = "dispatch.attach", cancelled = (why == "cancelled"), reason = why, detail = detail }
        end
        target_block_id = worker.block_id
      end

      local mode = args.mode
      if not mode then
        local chosen_mode, why, detail = rex.ui.pick{
          confirm = "Attach",
          items = {
            { id = "float", title = "Floating layer", subtitle = "Overlay in current window", icon = "terminal" },
            { id = "split", title = "Split pane", subtitle = "Place beside focused pane", icon = "code" },
          },
          placeholder = "Choose attachment mode...",
          title = "Dispatch: Attach Mode",
        }
        if chosen_mode == nil then
          return { action = "dispatch.attach", cancelled = (why == "cancelled"), reason = why, detail = detail }
        end
        mode = chosen_mode
      end

      local result = (mode == "split")
        and attach_block_split(ctx, target_block_id)
        or float_or_toggle_block(ctx, cfg, target_block_id, "normal")
      result.catalog_id = "dispatch.attach"
      return result
    end,
    title = "Dispatch: Attach Worker",
  }

  -- 4. dispatch.spawn -> rex.action "dispatch_spawn"
  rex.action{
    args = { cwd = "string?", host_id = "string?", placement = "string?", task = "string?" },
    category = "Dispatch",
    description = "Prompt for task and working directory and spawn a new Codex worker via Dispatch CLI (catalog: dispatch.spawn)",
    keywords = "dispatch spawn start codex worker agent new",
    name = "dispatch_spawn",
    run = function(ctx, args)
      local cfg = current_config()
      local host_id = args.host_id or cfg.host_id
      if not host_id or #trim(host_id) == 0 then
        error("dispatch.spawn requires host_id (configure opts.host_id, DISPATCH_HOST_ID, or pass host_id=...)", 0)
      end
      local task = args.task
      if not task or #trim(task) == 0 then
        local typed_task, why, detail = rex.ui.input{
          confirm = "Next",
          placeholder = "Describe the task for the new Codex worker...",
          title = "Dispatch: Spawn Worker Task",
        }
        if typed_task == nil or #trim(typed_task) == 0 then
          return { action = "dispatch.spawn", cancelled = (why == "cancelled" or typed_task ~= nil), reason = why or "empty", detail = detail }
        end
        task = trim(typed_task)
      end

      local cwd = args.cwd
      if not cwd or #trim(cwd) == 0 then
        local default_cwd = ""
        if ctx.block_id then
          local pwd_res = rex.block.call("com.superlogical.terminal", "pwd", { block_id = ctx.block_id })
          if type(pwd_res) == "table" and type(pwd_res.cwd) == "string" then
            default_cwd = pwd_res.cwd
          end
        end
        local typed_cwd, why, detail = rex.ui.input{
          confirm = "Spawn Codex Worker",
          placeholder = "/absolute/path/to/workspace",
          title = "Dispatch: Worker Directory (cwd)",
          value = default_cwd,
        }
        if typed_cwd == nil or #trim(typed_cwd) == 0 then
          return { action = "dispatch.spawn", cancelled = (why == "cancelled" or typed_cwd ~= nil), reason = why or "empty", detail = detail }
        end
        cwd = trim(typed_cwd)
      end

      local subargs = {
        "runtime",
        "agent",
        "start",
        "--host-id",
        trim(host_id),
        "--cwd",
        cwd,
        "--initial-prompt",
        task,
        "--placement",
        args.placement or "detached",
        "--confirm",
        "--idempotency-key",
        build_idempotency_key("rex-palette-spawn"),
        "--operator-reference",
        cfg.operator_reference,
      }
      local res, err = run_command(ctx, build_dispatch_argv(cfg, subargs), cfg.timeout_seconds)
      if res == nil then
        error("dispatch.spawn failed: " .. tostring(err), 0)
      end
      if not res.ok then
        error("dispatch.spawn exited " .. tostring(res.code) .. ": " .. trim(res.stderr or res.output), 0)
      end
      return {
        catalog_id = "dispatch.spawn",
        cwd = cwd,
        host_id = trim(host_id),
        parsed = parse_json_output(res.output),
        task = task,
        transport = res.transport,
      }
    end,
    title = "Dispatch: Spawn Codex Worker",
  }

  -- 5. dispatch.message -> rex.action "dispatch_message"
  rex.action{
    args = { actor_id = "string?", body = "string?", recipient = "string?" },
    category = "Dispatch",
    description = "Pick a Dispatch worker, prompt for a message body, and send a durable message (catalog: dispatch.message)",
    keywords = "dispatch message send inbox worker agent",
    name = "dispatch_message",
    run = function(ctx, args)
      local cfg = current_config()
      local actor_id = args.actor_id or cfg.actor_id
      if not actor_id or #trim(actor_id) == 0 then
        error("dispatch.message requires an explicit sender actor_id (configure opts.actor_id, DISPATCH_ACTOR_ID, or pass actor_id=...)", 0)
      end
      actor_id = trim(actor_id)

      local recipient = args.recipient
      if not recipient or #trim(recipient) == 0 then
        local workers = collect_workers(ctx, cfg)
        local worker, why, detail = pick_worker(
          "Dispatch: Message Worker",
          "Select a worker to message...",
          workers,
          function(w) return w.agent_id ~= nil end
        )
        if worker == nil then
          return { action = "dispatch.message", cancelled = (why == "cancelled"), reason = why, detail = detail }
        end
        recipient = worker.agent_id
      end

      local body = args.body
      if not body or #trim(body) == 0 then
        local typed_body, why, detail = rex.ui.input{
          confirm = "Send Message",
          placeholder = "Enter durable message for " .. tostring(recipient) .. "...",
          title = "Dispatch: Message Body",
        }
        if typed_body == nil or #trim(typed_body) == 0 then
          return { action = "dispatch.message", cancelled = (why == "cancelled" or typed_body ~= nil), reason = why or "empty", detail = detail }
        end
        body = trim(typed_body)
      end

      local subargs = {
        "message",
        "send",
        "--actor-id",
        actor_id,
        "--recipient-reference",
        recipient,
        "--body",
        body,
        "--idempotency-key",
        build_idempotency_key("rex-palette-msg"),
        "--operator-reference",
        cfg.operator_reference,
        "--activation",
        "request_delivery",
      }
      local res, err = run_command(ctx, build_dispatch_argv(cfg, subargs), cfg.timeout_seconds)
      if res == nil then
        error("dispatch.message failed: " .. tostring(err), 0)
      end
      if not res.ok then
        error("dispatch.message exited " .. tostring(res.code) .. ": " .. trim(res.stderr or res.output), 0)
      end
      return {
        actor_id = actor_id,
        catalog_id = "dispatch.message",
        parsed = parse_json_output(res.output),
        recipient = recipient,
        transport = res.transport,
      }
    end,
    title = "Dispatch: Send Message to Worker",
  }

  -- 6. dispatch.stop -> rex.action "dispatch_stop"
  rex.action{
    args = {
      conversation_id = "string?",
      expected_block_id = "string?",
      expected_instance_id = "string?",
      expected_process_generation = "string?",
      expected_process_pid = "number?",
      expected_session_id = "string?",
      host_id = "string?",
      mode = "string?",
      target = "string?",
    },
    category = "Dispatch",
    description = "Pick a Dispatch worker and confirm graceful or turn-boundary armed teardown (catalog: dispatch.stop)",
    keywords = "dispatch stop teardown kill graceful turn boundary worker",
    name = "dispatch_stop",
    run = function(ctx, args)
      local cfg = current_config()
      local selected_worker = nil
      local conversation_id = args.conversation_id or args.target
      if not conversation_id or #trim(conversation_id) == 0 then
        local workers = collect_workers(ctx, cfg)
        local worker, why, detail = pick_worker(
          "Dispatch: Stop Worker",
          "Select a managed worker to stop...",
          workers,
          function(w) return w.agent_id ~= nil and w.block_id ~= nil end
        )
        if worker == nil then
          return { action = "dispatch.stop", cancelled = (why == "cancelled"), reason = why, detail = detail }
        end
        selected_worker = worker
        conversation_id = worker.agent_id
      else
        local workers = collect_workers(ctx, cfg)
        selected_worker = find_worker_by_id(workers, conversation_id)
        if selected_worker and selected_worker.agent_id then
          conversation_id = selected_worker.agent_id
        end
      end

      local host_id = args.host_id or (selected_worker and selected_worker.host_id) or cfg.host_id
      local block_id = args.expected_block_id or (selected_worker and selected_worker.block_id)
      local session_id = args.expected_session_id or (selected_worker and selected_worker.session_id) or ctx.session_id
      local instance_id = args.expected_instance_id or (selected_worker and selected_worker.instance_id)
      if not instance_id or #trim(instance_id) == 0 then
        local info = rex.call("server.info", {})
        if type(info) == "table" and type(info.instance_id) == "string" then
          instance_id = info.instance_id
        end
      end

      if not host_id or #trim(host_id) == 0 then
        error("dispatch.stop requires host_id for " .. tostring(conversation_id), 0)
      end
      if not block_id or #trim(block_id) == 0 then
        error("dispatch.stop requires a live bound Rex block for " .. tostring(conversation_id), 0)
      end
      if not session_id or #trim(session_id) == 0 then
        error("dispatch.stop requires expected_session_id for " .. tostring(conversation_id), 0)
      end
      if not instance_id or #trim(instance_id) == 0 then
        error("dispatch.stop requires expected_instance_id for " .. tostring(conversation_id), 0)
      end

      local process_pid = args.expected_process_pid
      local process_generation = args.expected_process_generation
      if process_pid == nil or not process_generation or #trim(process_generation) == 0 then
        local live_pid, live_gen, proc_err = resolve_live_process_identity(ctx, block_id, session_id)
        if proc_err ~= nil then
          error("dispatch.stop cannot verify live worker process: " .. proc_err, 0)
        end
        process_pid = live_pid
        process_generation = live_gen
      end

      local stop_mode = args.mode
      if not stop_mode then
        local chosen_mode, why, detail = rex.ui.pick{
          confirm = "Confirm Stop",
          items = {
            {
              detail = "armed",
              icon = "clock",
              id = "turn_boundary",
              subtitle = "Finish the current turn cleanly, then stop",
              title = "Arm turn-boundary teardown",
            },
            {
              detail = "now",
              icon = "gear",
              id = "graceful",
              subtitle = "Send graceful shutdown signal immediately",
              title = "Graceful stop now",
            },
            {
              detail = "abort",
              icon = "tag",
              id = "cancel",
              subtitle = "Keep the worker running",
              title = "Cancel",
            },
          },
          placeholder = "Confirm teardown for " .. tostring(conversation_id) .. " (pid " .. tostring(process_pid) .. ")...",
          title = "Dispatch: Confirm Worker Stop",
        }
        if chosen_mode == nil or chosen_mode == "cancel" then
          return { action = "dispatch.stop", cancelled = true, reason = why or "cancelled", detail = detail }
        end
        stop_mode = chosen_mode
      end

      local subargs = {
        "runtime",
        "agent",
        "stop",
        "--host-id",
        trim(host_id),
        "--conversation-id",
        trim(conversation_id),
        "--expected-instance-id",
        trim(instance_id),
        "--expected-session-id",
        trim(session_id),
        "--expected-block-id",
        trim(block_id),
        "--expected-process-pid",
        tostring(math.floor(process_pid)),
        "--expected-process-generation",
        trim(process_generation),
        "--confirm",
        "--operator-reference",
        cfg.operator_reference,
      }
      if stop_mode == "turn_boundary" then
        subargs[#subargs + 1] = "--arm-at-turn-end"
      end
      local res, err = run_command(ctx, build_dispatch_argv(cfg, subargs), cfg.timeout_seconds)
      if res == nil then
        error("dispatch.stop failed: " .. tostring(err), 0)
      end
      if not res.ok then
        error("dispatch.stop exited " .. tostring(res.code) .. ": " .. trim(res.stderr or res.output), 0)
      end
      return {
        catalog_id = "dispatch.stop",
        conversation_id = trim(conversation_id),
        mode = stop_mode,
        parsed = parse_json_output(res.output),
        process_pid = math.floor(process_pid),
        transport = res.transport,
      }
    end,
    title = "Dispatch: Stop Worker",
  }

  -- 7. dispatch.attention_queue -> rex.action "dispatch_attention_queue"
  rex.action{
    args = { server = "string?", session_id = "string?" },
    category = "Dispatch",
    description = "Toggle or open the floating Dispatch Dashboard straight into the Attention Queue triage view (catalog: dispatch.attention_queue)",
    keywords = "dispatch attention queue triage approvals dashboard floating",
    name = "dispatch_attention_queue",
    run = function(ctx, args)
      local cfg = current_config()
      local session_id = args.session_id or ctx.session_id
      if not session_id then
        error("dispatch.attention_queue requires an active Rex session_id", 0)
      end
      local server = args.server or cfg.server or ctx.server
      if not server then
        error("dispatch.attention_queue requires server (configure opts.server, DISPATCH_REX_SERVER, or pass server=...)", 0)
      end
      local dashboard_args = {
        "--server",
        server,
        "--session-id",
        session_id,
        "--view",
        "attention",
        "--label",
        cfg.attention_label,
        "--json",
      }
      if cfg.host_id and #trim(cfg.host_id) > 0 then
        dashboard_args[#dashboard_args + 1] = "--host-id"
        dashboard_args[#dashboard_args + 1] = trim(cfg.host_id)
      end
      if cfg.db_path and #trim(cfg.db_path) > 0 then
        dashboard_args[#dashboard_args + 1] = "--db"
        dashboard_args[#dashboard_args + 1] = trim(cfg.db_path)
      end
      local argv = build_dashboard_argv(cfg, dashboard_args)
      local res, err = run_command(ctx, argv, cfg.timeout_seconds)
      if res == nil then
        error("dispatch.attention_queue failed: " .. tostring(err), 0)
      end
      if not res.ok then
        error("dispatch.attention_queue exited " .. tostring(res.code) .. ": " .. trim(res.stderr or res.output), 0)
      end
      return {
        catalog_id = "dispatch.attention_queue",
        parsed = parse_json_output(res.output),
        session_id = session_id,
        transport = res.transport,
      }
    end,
    title = "Dispatch: Attention Queue",
  }

  registered_rex = rex
  return M
end

return M
