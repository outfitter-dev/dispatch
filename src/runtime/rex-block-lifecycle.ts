import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { createRexInvoker } from './rex-client.js';

export const rexBlockIdSchema = z.string().regex(/^block:[a-z0-9-]+$/);
export const rexSessionIdSchema = z.string().regex(/^session:[a-z0-9-]+$/);
export const rexWindowIdSchema = z.string().regex(/^window:[a-z0-9-]+$/);
export const rexLayerIdSchema = z.string().regex(/^layer:[a-z0-9-]+$/);
export const rexClientIdSchema = z.string().regex(/^client:[a-z0-9-]+$/);

export const floatBoundsSchema = z
  .object({
    h: z.number().gt(0).lte(1),
    w: z.number().gt(0).lte(1),
    x: z.number().gte(0).lt(1),
    y: z.number().gte(0).lt(1),
  })
  .refine((bounds) => bounds.x + bounds.w <= 1 && bounds.y + bounds.h <= 1, {
    error: 'Floating layer bounds must fit inside the window [0..1]',
  });

export const defaultFloatBounds = {
  h: 0.84,
  w: 0.84,
  x: 0.08,
  y: 0.08,
} as const;

const luaHelpers = `
  local function must(method, args)
    local res, err = rex.call(method, args or {})
    if err then error(method .. ": " .. tostring(err)) end
    return res
  end

  local function verify_instance(expected_instance)
    local status = must("server.status")
    if expected_instance and status.instance_id ~= expected_instance then
      return nil, status.instance_id
    end
    return status, status.instance_id
  end

  local function resolve_block_session(block_id)
    local resolved = must("target.resolve", {
      kinds = { "session" },
      queries = { block_id },
    })
    local entry = resolved.results and resolved.results[1]
    if not entry or entry.status ~= "resolved" or not entry.target or not entry.target.session_id then
      return nil
    end
    return entry.target.session_id
  end

  local function is_block_authorized(sid, block_id, authorized_session_id, managed_block)
    if not authorized_session_id then
      return true
    end
    if sid == authorized_session_id then
      return true
    end
    return managed_block == true
  end

  local function find_block_layer(view, block_id)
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
`;

const attachScript = `${luaHelpers}
  local args = rex.args
  local status, actual_instance = verify_instance(args.instance_id)
  if not status then
    return { error = "instance_mismatch", instance_id = actual_instance }
  end
  local sid = resolve_block_session(args.block_id)
  if not sid then
    return { error = "block_not_found" }
  end
  if not is_block_authorized(sid, args.block_id, args.authorized_session_id, args.managed_block) then
    return { error = "block_outside_workspace", session_id = sid }
  end
  must("session.attach", { session_id = sid })
  local blocks_res = must("session.list_blocks", { session_id = sid })
  local target_block = nil
  local placed_anchor = nil
  for _, blk in ipairs(blocks_res.blocks or {}) do
    if blk.block_id == args.block_id then
      target_block = blk
    elseif blk.placement == "placed" and blk.window_id ~= nil then
      if args.anchor_block_id and blk.block_id == args.anchor_block_id then
        placed_anchor = blk
      elseif not args.anchor_block_id and not placed_anchor then
        placed_anchor = blk
      end
    end
  end
  if not target_block then
    return { error = "block_not_found" }
  end

  if args.mode == "transfer" then
    if not target_block.window_id then
      return { error = "block_not_in_window" }
    end
    if args.to_session_id == sid then
      return { error = "same_session" }
    end
    must("session.attach", { session_id = args.to_session_id })
    must("session.transfer_window", {
      focus = args.focus == true,
      session_id = sid,
      to_session_id = args.to_session_id,
      window_id = target_block.window_id,
    })
    return {
      action = "transferred",
      block_id = args.block_id,
      layer_id = nil,
      layer_state = nil,
      session_id = args.to_session_id,
      window_id = target_block.window_id,
    }
  end

  -- A windowless session has nothing to place the block beside. Rex moves a
  -- block only next to a placed one, so open a window with a short-lived holder.
  if not args.anchor_block_id and not placed_anchor and not target_block.window_id then
    if args.mode == "float" and args.layer_state == "minimized" then
      return { error = "no_host_window" }
    end
    local opened = must("session.new_window", {
      focus = args.focus == true,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        options = {
          command = { "/bin/cat" },
          exit = { on_completion = true, quick_exit_threshold_ms = 0 },
          login = false,
          shell = "none",
        },
      }},
      session_id = sid,
      window_label = target_block.label,
    })
    local _, move_err = rex.call("session.move_block", {
      anchor_block_id = opened.block_ids[1],
      block_id = args.block_id,
      session_id = sid,
    })
    must("block.close", { block_id = opened.block_ids[1], session_id = sid })
    if move_err then error("session.move_block: " .. tostring(move_err)) end
    if args.focus ~= false then
      must("session.focus_block", { session_id = sid, block_id = args.block_id })
    end
    return {
      action = "opened",
      block_id = args.block_id,
      layer_id = nil,
      layer_state = nil,
      session_id = sid,
      window_id = opened.window_id,
    }
  end

  if args.mode == "split" then
    if not placed_anchor then
      return { error = "anchor_not_placed" }
    end
    must("session.move_block", {
      anchor_block_id = placed_anchor.block_id,
      block_id = args.block_id,
      direction = args.direction or "horizontal",
      ratio = args.ratio or 0.5,
      session_id = sid,
      side = args.side or "after",
    })
    if args.focus == true then
      must("session.focus_block", { session_id = sid, block_id = args.block_id })
    end
    local view = must("session.view", { session_id = sid })
    local loc = find_block_layer(view, args.block_id)
    return {
      action = "split",
      block_id = args.block_id,
      layer_id = loc and loc.layer_id or nil,
      layer_state = nil,
      session_id = sid,
      window_id = loc and loc.window_id or placed_anchor.window_id,
    }
  end

  -- mode == "float" (default): one-action floating layer toggle or lift.
  local view = must("session.view", { session_id = sid })
  local loc = find_block_layer(view, args.block_id)
  if loc and loc.kind == "floating" then
    local desired = args.layer_state or "toggle"
    local next_state = desired
    if desired == "toggle" then
      next_state = (loc.state == "minimized") and "normal" or "minimized"
    end
    must("session.set_layer_state", {
      focus = (next_state == "normal") and (args.focus ~= false),
      layer_id = loc.layer_id,
      session_id = sid,
      state = next_state,
    })
    return {
      action = (next_state == "minimized") and "minimized" or "floated",
      block_id = args.block_id,
      layer_id = loc.layer_id,
      layer_state = next_state,
      session_id = sid,
      window_id = loc.window_id,
    }
  end

  if not target_block.window_id then
    if not placed_anchor then
      return { error = "anchor_not_placed" }
    end
    must("session.move_block", {
      anchor_block_id = placed_anchor.block_id,
      block_id = args.block_id,
      direction = "horizontal",
      ratio = 0.5,
      session_id = sid,
      side = "after",
    })
  end

  local floated = must("session.float_block", {
    block_id = args.block_id,
    bounds = args.bounds,
    session_id = sid,
  })
  local final_state = "normal"
  if args.layer_state == "minimized" then
    must("session.set_layer_state", {
      focus = false,
      layer_id = floated.layer_id,
      session_id = sid,
      state = "minimized",
    })
    final_state = "minimized"
  elseif args.focus ~= false then
    must("session.focus_block", { session_id = sid, block_id = args.block_id })
  end
  local updated_view = must("session.view", { session_id = sid })
  local updated_loc = find_block_layer(updated_view, args.block_id)
  return {
    action = (final_state == "minimized") and "minimized" or "floated",
    block_id = args.block_id,
    layer_id = floated.layer_id,
    layer_state = final_state,
    session_id = sid,
    window_id = updated_loc and updated_loc.window_id or nil,
  }
`;

const detachScript = `${luaHelpers}
  local args = rex.args
  local status, actual_instance = verify_instance(args.instance_id)
  if not status then
    return { error = "instance_mismatch", instance_id = actual_instance }
  end
  local sid = resolve_block_session(args.block_id)
  if not sid then
    return { error = "block_not_found" }
  end
  if not is_block_authorized(sid, args.block_id, args.authorized_session_id, args.managed_block) then
    return { error = "block_outside_workspace", session_id = sid }
  end
  must("session.attach", { session_id = sid })

  if args.mode == "minimize" then
    local view = must("session.view", { session_id = sid })
    local loc = find_block_layer(view, args.block_id)
    if not loc or loc.kind ~= "floating" then
      return { error = "not_floating" }
    end
    must("session.set_layer_state", {
      focus = false,
      layer_id = loc.layer_id,
      session_id = sid,
      state = "minimized",
    })
    return {
      action = "minimized",
      block_id = args.block_id,
      layer_id = loc.layer_id,
      session_id = sid,
      window_id = loc.window_id,
    }
  end

  local blocks_res = must("session.list_blocks", { session_id = sid })
  local found = nil
  for _, blk in ipairs(blocks_res.blocks or {}) do
    if blk.block_id == args.block_id then
      found = blk
      break
    end
  end
  if not found then
    return { error = "block_not_found" }
  end
  if found.placement == "placed" and found.window_id ~= nil then
    must("session.detach_block", {
      block_id = args.block_id,
      session_id = sid,
    })
  end
  return {
    action = "detached",
    block_id = args.block_id,
    layer_id = nil,
    session_id = sid,
    window_id = nil,
  }
`;

const focusScript = `${luaHelpers}
  local args = rex.args
  local status, actual_instance = verify_instance(args.instance_id)
  if not status then
    return { error = "instance_mismatch", instance_id = actual_instance }
  end
  local sid = resolve_block_session(args.block_id)
  if not sid then
    return { error = "block_not_found" }
  end
  if not is_block_authorized(sid, args.block_id, args.authorized_session_id, args.managed_block) then
    return { error = "block_outside_workspace", session_id = sid }
  end
  must("session.attach", { session_id = sid })
  local view = must("session.view", { session_id = sid })
  local loc = find_block_layer(view, args.block_id)
  if not loc then
    return { error = "block_detached", session_id = sid }
  end
  local restored_layer = false
  if loc.kind == "floating" and loc.state == "minimized" then
    must("session.set_layer_state", {
      focus = true,
      layer_id = loc.layer_id,
      session_id = sid,
      state = "normal",
    })
    restored_layer = true
  end
  must("session.focus_block", {
    block_id = args.block_id,
    session_id = sid,
  })
  return {
    block_id = args.block_id,
    layer_id = (loc.kind == "floating") and loc.layer_id or nil,
    restored_layer = restored_layer,
    session_id = sid,
    window_id = loc.window_id,
  }
`;

const clientSurfaceScript = `${luaHelpers}
  local args = rex.args
  local status, actual_instance = verify_instance(args.instance_id)
  if not status then
    return { status = "instance_mismatch", instance_id = actual_instance }
  end
  local function supports_action(inspected, action)
    for _, act in ipairs(inspected.actions or {}) do
      local act_name = type(act) == "table" and act.name or act
      if act_name == action then
        return true
      end
    end
    return false
  end

  local listed = must("client.list", {})
  local target_client_id = nil
  local saw_non_cli_client = false
  if args.client_id then
    local inspected, inspect_err = rex.call("client.inspect", { client_id = args.client_id })
    if inspect_err or not inspected then
      return { client_id = args.client_id, status = "unavailable" }
    end
    if not supports_action(inspected, args.action) then
      return {
        action = args.action,
        client_id = args.client_id,
        status = "unsupported_action",
      }
    end
    target_client_id = args.client_id
  else
    local first_non_cli_id = nil
    for _, client in ipairs(listed.clients or {}) do
      local kind = client.info and client.info.kind
      if kind ~= "cli" then
        saw_non_cli_client = true
        if not first_non_cli_id then
          first_non_cli_id = client.client_id
        end
        local inspected, inspect_err = rex.call("client.inspect", { client_id = client.client_id })
        if not inspect_err and inspected and supports_action(inspected, args.action) then
          target_client_id = client.client_id
          break
        end
      end
    end
    if not target_client_id then
      if saw_non_cli_client then
        return {
          action = args.action,
          client_id = first_non_cli_id,
          status = "unsupported_action",
        }
      end
      return { status = "unavailable" }
    end
  end
  -- Single-shot client.perform: never retry on timeout because the client
  -- may still execute the timed-out action.
  local performed, perform_err = rex.call("client.perform", {
    action = args.action,
    args = args.action_args or {},
    block_id = args.block_id,
    client_id = target_client_id,
    session_id = args.session_id,
    timeout_ms = args.timeout_ms or 3000,
  })
  if perform_err then
    local msg = tostring(perform_err)
    local timed_out = msg:lower():find("timeout", 1, true) ~= nil
      or msg:lower():find("deadline", 1, true) ~= nil
    return {
      action = args.action,
      client_id = target_client_id,
      error = msg,
      status = timed_out and "timed_out" or "failed",
    }
  end
  return {
    action = args.action,
    client_id = target_client_id,
    performed_by = performed and performed.performed_by or nil,
    status = "performed",
  }
`;

const errorResultSchema = z.object({
  error: z.string(),
  instance_id: z.string().optional(),
  session_id: z.string().optional(),
});

const attachSuccessSchema = z.object({
  action: z.enum(['floated', 'minimized', 'opened', 'split', 'transferred']),
  block_id: rexBlockIdSchema,
  layer_id: rexLayerIdSchema.nullish(),
  layer_state: z.enum(['minimized', 'normal']).nullish(),
  session_id: rexSessionIdSchema,
  window_id: rexWindowIdSchema.nullish(),
});

const detachSuccessSchema = z.object({
  action: z.enum(['detached', 'minimized']),
  block_id: rexBlockIdSchema,
  layer_id: rexLayerIdSchema.nullish(),
  session_id: rexSessionIdSchema,
  window_id: rexWindowIdSchema.nullish(),
});

const focusSuccessSchema = z.object({
  block_id: rexBlockIdSchema,
  layer_id: rexLayerIdSchema.nullish(),
  restored_layer: z.boolean(),
  session_id: rexSessionIdSchema,
  window_id: rexWindowIdSchema,
});

const clientSurfaceRawSchema = z.object({
  action: z.string().optional(),
  client_id: rexClientIdSchema.optional(),
  error: z.string().optional(),
  instance_id: z.string().optional(),
  performed_by: z.string().nullish(),
  status: z.enum([
    'failed',
    'instance_mismatch',
    'performed',
    'timed_out',
    'unavailable',
    'unsupported_action',
  ]),
});

export type AttachBlockInput = Readonly<{
  anchorBlockId?: string;
  authorizedBlockIds?: ReadonlySet<string>;
  authorizedSessionId?: string;
  blockId: string;
  bounds?: z.infer<typeof floatBoundsSchema>;
  direction?: 'horizontal' | 'vertical';
  expectedInstanceId?: string;
  focus?: boolean;
  layerState?: 'minimized' | 'normal' | 'toggle';
  mode?: 'float' | 'split' | 'transfer';
  ratio?: number;
  side?: 'after' | 'before';
  toSessionId?: string;
}>;

export type AttachBlockReceipt = Readonly<{
  /** `opened` means the session had no window, so the block got its own. */
  action: 'floated' | 'minimized' | 'opened' | 'split' | 'transferred';
  blockId: string;
  layerId: string | null;
  layerState: 'minimized' | 'normal' | null;
  sessionId: string;
  windowId: string | null;
}>;

export type DetachBlockInput = Readonly<{
  authorizedBlockIds?: ReadonlySet<string>;
  authorizedSessionId?: string;
  blockId: string;
  expectedInstanceId?: string;
  mode?: 'detach' | 'minimize';
}>;

export type DetachBlockReceipt = Readonly<{
  action: 'detached' | 'minimized';
  blockId: string;
  layerId: string | null;
  sessionId: string;
  windowId: string | null;
}>;

export type ClientSurfaceRequest = Readonly<{
  action: string;
  args?: Record<string, unknown>;
  clientId?: string;
  timeoutMs?: number;
}>;

export type ClientSurfaceReceipt = Readonly<{
  action: string | null;
  attempted: boolean;
  clientId: string | null;
  performedBy: string | null;
  retried: false;
  status:
    | 'failed'
    | 'performed'
    | 'skipped'
    | 'timed_out'
    | 'unavailable'
    | 'unsupported_action';
}>;

export type FocusBlockInput = Readonly<{
  authorizedBlockIds?: ReadonlySet<string>;
  authorizedSessionId?: string;
  blockId: string;
  expectedInstanceId?: string;
  surfaceClient?: ClientSurfaceRequest;
}>;

export type FocusBlockReceipt = Readonly<{
  blockId: string;
  clientSurface: ClientSurfaceReceipt;
  layerId: string | null;
  restoredLayer: boolean;
  sessionId: string;
  windowId: string;
}>;

export type RexBlockLifecycleClient = Readonly<{
  attach: (
    input: AttachBlockInput
  ) => Trails.Result<AttachBlockReceipt, Trails.TrailsError>;
  detach: (
    input: DetachBlockInput
  ) => Trails.Result<DetachBlockReceipt, Trails.TrailsError>;
  focus: (
    input: FocusBlockInput
  ) => Trails.Result<FocusBlockReceipt, Trails.TrailsError>;
  surfaceClient: (
    input: ClientSurfaceRequest &
      Readonly<{
        blockId: string;
        expectedInstanceId?: string;
        sessionId: string;
      }>
  ) => ClientSurfaceReceipt;
}>;

const ANCHOR_NOT_PLACED = 'anchor block is missing or not placed in a window';

/** True when an attach failed only because its anchor is not in a window. */
export const isAnchorNotPlaced = (error: Trails.TrailsError): boolean =>
  error.message.includes(ANCHOR_NOT_PLACED);

const mapLuaError = (code: string, blockId: string): Trails.TrailsError => {
  switch (code) {
    case 'anchor_not_placed': {
      return new Trails.ConflictError(
        `Cannot place ${blockId}: ${ANCHOR_NOT_PLACED}`
      );
    }
    case 'block_detached': {
      return new Trails.ConflictError(
        `Block ${blockId} is detached; attach it to a floating layer or split before focusing`
      );
    }
    case 'block_not_found': {
      return new Trails.NotFoundError(`Rex block ${blockId} was not found`);
    }
    case 'block_not_in_window': {
      return new Trails.ConflictError(
        `Block ${blockId} is not placed in a window and cannot be transferred`
      );
    }
    case 'block_outside_workspace': {
      return new Trails.ConflictError(
        `Block ${blockId} is outside this host’s owned Rex workspace and active managed launches`
      );
    }
    case 'instance_mismatch': {
      return new Trails.ConflictError(
        'The Rex server instance changed before block mutation'
      );
    }
    case 'no_host_window': {
      return new Trails.ConflictError(
        `Cannot minimize ${blockId}: its session has no window to hold a minimized layer`
      );
    }
    case 'not_floating': {
      return new Trails.ConflictError(
        `Block ${blockId} is not in a floating layer and cannot be minimized`
      );
    }
    case 'same_session': {
      return new Trails.ValidationError(
        'Destination session must differ from the block’s current session'
      );
    }
    default: {
      return new Trails.ConflictError(
        `Rex block operation failed (${code}) for ${blockId}`
      );
    }
  }
};

export const createRexBlockLifecycleClient = (
  server: string,
  options: Readonly<{
    invoke?: (
      args: string[],
      invokeOptions?: Readonly<{ timeoutMs?: number }>
    ) => unknown;
  }> = {}
): RexBlockLifecycleClient => {
  const defaultInvoke = options.invoke
    ? (args: string[], invokeOptions?: Readonly<{ timeoutMs?: number }>) =>
        options.invoke?.(args, invokeOptions)
    : (args: string[], invokeOptions?: Readonly<{ timeoutMs?: number }>) =>
        createRexInvoker(server, invokeOptions)(args);

  const run = (
    script: string,
    args: object,
    invokeOptions?: Readonly<{ timeoutMs?: number }>
  ): unknown =>
    defaultInvoke(
      ['do', '-e', script, '--args', JSON.stringify(args), '--json'],
      invokeOptions
    );

  const surfaceClient: RexBlockLifecycleClient['surfaceClient'] = (input) => {
    const clientTimeoutMs = input.timeoutMs ?? 3000;
    try {
      const raw = run(
        clientSurfaceScript,
        {
          action: input.action,
          action_args: input.args ?? {},
          block_id: input.blockId,
          client_id: input.clientId ?? null,
          instance_id: input.expectedInstanceId ?? null,
          session_id: input.sessionId,
          timeout_ms: clientTimeoutMs,
        },
        { timeoutMs: Math.max(3000, clientTimeoutMs + 2000) }
      );
      const parsed = clientSurfaceRawSchema.parse(raw);
      return {
        action: parsed.action ?? input.action,
        attempted:
          parsed.status === 'performed' ||
          parsed.status === 'timed_out' ||
          parsed.status === 'failed',
        clientId: parsed.client_id ?? input.clientId ?? null,
        performedBy: parsed.performed_by ?? null,
        retried: false,
        status:
          parsed.status === 'instance_mismatch' ? 'unavailable' : parsed.status,
      };
    } catch {
      // Never retry a client.perform that failed or timed out at the transport boundary.
      return {
        action: input.action,
        attempted: true,
        clientId: input.clientId ?? null,
        performedBy: null,
        retried: false,
        status: 'timed_out',
      };
    }
  };

  return {
    attach: (input) => {
      const mode = input.mode ?? 'float';
      if (mode === 'transfer' && !input.toSessionId) {
        return Trails.Result.err(
          new Trails.ValidationError(
            'Transfer mode requires a destination toSessionId'
          )
        );
      }
      const bounds = input.bounds ?? defaultFloatBounds;
      const raw = run(attachScript, {
        anchor_block_id: input.anchorBlockId ?? null,
        authorized_session_id: input.authorizedSessionId ?? null,
        block_id: input.blockId,
        bounds,
        direction: input.direction ?? 'horizontal',
        focus: input.focus,
        instance_id: input.expectedInstanceId ?? null,
        layer_state: input.layerState ?? 'toggle',
        managed_block: input.authorizedBlockIds?.has(input.blockId) ?? false,
        mode,
        ratio: input.ratio ?? 0.5,
        side: input.side ?? 'after',
        to_session_id: input.toSessionId ?? null,
      });
      const err = errorResultSchema.safeParse(raw);
      if (err.success) {
        return Trails.Result.err(mapLuaError(err.data.error, input.blockId));
      }
      const parsed = attachSuccessSchema.parse(raw);
      return Trails.Result.ok({
        action: parsed.action,
        blockId: parsed.block_id,
        layerId: parsed.layer_id ?? null,
        layerState: parsed.layer_state ?? null,
        sessionId: parsed.session_id,
        windowId: parsed.window_id ?? null,
      });
    },
    detach: (input) => {
      const raw = run(detachScript, {
        authorized_session_id: input.authorizedSessionId ?? null,
        block_id: input.blockId,
        instance_id: input.expectedInstanceId ?? null,
        managed_block: input.authorizedBlockIds?.has(input.blockId) ?? false,
        mode: input.mode ?? 'detach',
      });
      const err = errorResultSchema.safeParse(raw);
      if (err.success) {
        return Trails.Result.err(mapLuaError(err.data.error, input.blockId));
      }
      const parsed = detachSuccessSchema.parse(raw);
      return Trails.Result.ok({
        action: parsed.action,
        blockId: parsed.block_id,
        layerId: parsed.layer_id ?? null,
        sessionId: parsed.session_id,
        windowId: parsed.window_id ?? null,
      });
    },
    focus: (input) => {
      const raw = run(focusScript, {
        authorized_session_id: input.authorizedSessionId ?? null,
        block_id: input.blockId,
        instance_id: input.expectedInstanceId ?? null,
        managed_block: input.authorizedBlockIds?.has(input.blockId) ?? false,
      });
      const err = errorResultSchema.safeParse(raw);
      if (err.success) {
        return Trails.Result.err(mapLuaError(err.data.error, input.blockId));
      }
      const focused = focusSuccessSchema.parse(raw);
      const clientSurface: ClientSurfaceReceipt =
        input.surfaceClient === undefined
          ? {
              action: null,
              attempted: false,
              clientId: null,
              performedBy: null,
              retried: false,
              status: 'skipped',
            }
          : surfaceClient({
              ...input.surfaceClient,
              blockId: focused.block_id,
              expectedInstanceId: input.expectedInstanceId,
              sessionId: focused.session_id,
            });
      return Trails.Result.ok({
        blockId: focused.block_id,
        clientSurface,
        layerId: focused.layer_id ?? null,
        restoredLayer: focused.restored_layer,
        sessionId: focused.session_id,
        windowId: focused.window_id,
      });
    },
    surfaceClient,
  };
};
