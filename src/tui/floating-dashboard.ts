import { fileURLToPath } from 'node:url';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import {
  floatBoundsSchema,
  rexBlockIdSchema,
  rexLayerIdSchema,
  rexSessionIdSchema,
  rexWindowIdSchema,
} from '../runtime/rex-block-lifecycle.js';
import { createRexInvoker } from '../runtime/rex-client.js';
import type { DashboardViewMode } from './dashboard-state.js';

export const DEFAULT_DASHBOARD_LAYER_LABEL = 'dispatch-dashboard';

export const fullSizeDashboardBounds = {
  h: 0.94,
  w: 0.94,
  x: 0.03,
  y: 0.03,
} as const;

const toggleDashboardScript = `
  local function must(method, args)
    local res, err = rex.call(method, args or {})
    if err then error(method .. ": " .. tostring(err)) end
    return res
  end

  local args = rex.args
  local status = must("server.status")
  if args.instance_id and status.instance_id ~= args.instance_id then
    return { error = "instance_mismatch", instance_id = status.instance_id }
  end

  local sid = args.session_id
  local attached, attach_err = rex.call("session.attach", { session_id = sid })
  if attach_err or not attached then
    return { error = "session_not_found" }
  end

  local view = must("session.view", { session_id = sid })
  local blocks_res = must("session.list_blocks", { session_id = sid })

  local labeled_blocks = {}
  for _, blk in ipairs(blocks_res.blocks or {}) do
    if blk.label == args.label then
      labeled_blocks[blk.block_id] = true
    end
  end

  local existing = nil
  for _, win in ipairs(view.windows or {}) do
    for _, layer in ipairs(win.layers or {}) do
      if layer.kind == "floating" then
        for _, blk in ipairs(layer.blocks or {}) do
          if labeled_blocks[blk.block_id] then
            existing = {
              block_id = blk.block_id,
              layer_id = layer.layer_id,
              state = layer.state or "normal",
              window_id = win.window_id,
            }
            break
          end
        end
      end
      if existing then break end
    end
    if existing then break end
  end

  if existing then
    local next_state = (existing.state == "minimized") and "normal" or "minimized"
    must("session.set_layer_state", {
      focus = (next_state == "normal"),
      layer_id = existing.layer_id,
      session_id = sid,
      state = next_state,
    })
    return {
      action = (next_state == "normal") and "shown" or "minimized",
      block_id = existing.block_id,
      layer_id = existing.layer_id,
      layer_state = next_state,
      session_id = sid,
      window_id = existing.window_id,
    }
  end

  local target_window_id = nil
  if args.window_id then
    for _, win in ipairs(view.windows or {}) do
      if win.window_id == args.window_id then
        target_window_id = win.window_id
        break
      end
    end
  end
  if not target_window_id then
    if view.active_window_id then
      target_window_id = view.active_window_id
    elseif view.windows and view.windows[1] then
      target_window_id = view.windows[1].window_id
    else
      return { error = "no_window" }
    end
  end

  local block_options = {
    command = args.command,
    exit = { on_completion = true, quick_exit_threshold_ms = 0 },
    login = false,
    shell = "none",
  }
  if args.cwd then
    block_options.cwd = args.cwd
  end

  local created = must("session.new_layer", {
    bounds = args.bounds,
    focus = true,
    layout = {
      block = {
        flavor = "com.superlogical.terminal.shell",
        label = args.label,
        options = block_options,
      },
    },
    session_id = sid,
    window_id = target_window_id,
  })

  return {
    action = "created",
    block_id = created.block_ids[1],
    layer_id = created.layer_id,
    layer_state = "normal",
    session_id = sid,
    window_id = target_window_id,
  }
`;

const errorSchema = z.object({
  error: z.string(),
  instance_id: z.string().optional(),
});

const successSchema = z.object({
  action: z.enum(['created', 'minimized', 'shown']),
  block_id: rexBlockIdSchema,
  layer_id: rexLayerIdSchema,
  layer_state: z.enum(['minimized', 'normal']),
  session_id: rexSessionIdSchema,
  window_id: rexWindowIdSchema,
});

export type ToggleFloatingDashboardInput = Readonly<{
  bounds?: z.infer<typeof floatBoundsSchema>;
  command?: readonly string[];
  cwd?: string;
  dbPath?: string;
  expectedInstanceId?: string;
  label?: string;
  server: string;
  sessionId: string;
  hostId?: string;
  view?: DashboardViewMode;
  windowId?: string;
}>;

export type ToggleFloatingDashboardReceipt = Readonly<{
  action: 'created' | 'minimized' | 'shown';
  blockId: string;
  layerId: string;
  layerState: 'minimized' | 'normal';
  sessionId: string;
  windowId: string;
}>;

export type ToggleFloatingDashboardOptions = Readonly<{
  invoke?: (args: string[]) => unknown;
}>;

export const resolveDefaultDashboardCommand = (input: {
  dbPath?: string;
  server: string;
  sessionId?: string;
  hostId?: string;
  view?: DashboardViewMode;
}): readonly string[] => {
  const tuiBinPath = fileURLToPath(
    new URL('../../bin/tui.ts', import.meta.url)
  );
  const command = [process.execPath, tuiBinPath, '--server', input.server];
  if (input.hostId !== undefined) {
    command.push('--host-id', input.hostId);
  }
  if (input.sessionId !== undefined) {
    command.push('--session-id', input.sessionId);
  }
  if (input.dbPath !== undefined) {
    command.push('--db', input.dbPath);
  }
  if (input.view !== undefined) {
    command.push('--view', input.view);
  }
  return command;
};

const NO_HOST_WINDOW = 'has no open window to host a floating Dashboard layer';

/** True when a toggle failed only because the session has no window. */
export const isNoHostWindow = (error: Trails.TrailsError): boolean =>
  error.message.includes(NO_HOST_WINDOW);

const mapToggleError = (
  code: string,
  sessionId: string
): Trails.TrailsError => {
  switch (code) {
    case 'instance_mismatch': {
      return new Trails.ConflictError(
        'The Rex server instance changed before toggling the floating Dashboard'
      );
    }
    case 'no_window': {
      return new Trails.ConflictError(`Session ${sessionId} ${NO_HOST_WINDOW}`);
    }
    case 'session_not_found': {
      return new Trails.NotFoundError(`Rex session ${sessionId} was not found`);
    }
    default: {
      return new Trails.ConflictError(
        `Could not toggle floating Dashboard (${code}) in ${sessionId}`
      );
    }
  }
};

/**
 * Toggles a full-size floating Dispatch Dashboard layer in any Rex session:
 * - Creates a new floating layer via `session.new_layer` if none exists
 * - Toggles `normal` <-> `minimized` via `session.set_layer_state` if one exists
 */
export const toggleFloatingDashboard = (
  input: ToggleFloatingDashboardInput,
  options: ToggleFloatingDashboardOptions = {}
): Trails.Result<ToggleFloatingDashboardReceipt, Trails.TrailsError> => {
  const sessionParsed = rexSessionIdSchema.safeParse(input.sessionId);
  if (!sessionParsed.success) {
    return Trails.Result.err(
      new Trails.ValidationError(`Invalid Rex sessionId: ${input.sessionId}`)
    );
  }
  const boundsParsed = floatBoundsSchema.safeParse(
    input.bounds ?? fullSizeDashboardBounds
  );
  if (!boundsParsed.success) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Floating Dashboard bounds must fit within [0..1]'
      )
    );
  }
  if (input.windowId !== undefined) {
    const windowParsed = rexWindowIdSchema.safeParse(input.windowId);
    if (!windowParsed.success) {
      return Trails.Result.err(
        new Trails.ValidationError(`Invalid Rex windowId: ${input.windowId}`)
      );
    }
  }
  const command =
    input.command ??
    resolveDefaultDashboardCommand({
      dbPath: input.dbPath,
      hostId: input.hostId,
      server: input.server,
      sessionId: input.sessionId,
      view: input.view,
    });
  if (
    command.length === 0 ||
    command.some((arg) => arg.length === 0 || arg.includes('\0'))
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Dashboard command must be a non-empty argument list without NUL bytes'
      )
    );
  }

  try {
    const invoke = options.invoke ?? createRexInvoker(input.server);
    const raw = invoke([
      'do',
      '-e',
      toggleDashboardScript,
      '--args',
      JSON.stringify({
        bounds: boundsParsed.data,
        command: [...command],
        cwd: input.cwd ?? null,
        instance_id: input.expectedInstanceId ?? null,
        label: input.label ?? DEFAULT_DASHBOARD_LAYER_LABEL,
        session_id: input.sessionId,
        window_id: input.windowId ?? null,
      }),
      '--json',
    ]);
    const err = errorSchema.safeParse(raw);
    if (err.success) {
      return Trails.Result.err(mapToggleError(err.data.error, input.sessionId));
    }
    const parsed = successSchema.parse(raw);
    return Trails.Result.ok({
      action: parsed.action,
      blockId: parsed.block_id,
      layerId: parsed.layer_id,
      layerState: parsed.layer_state,
      sessionId: parsed.session_id,
      windowId: parsed.window_id,
    });
  } catch (error) {
    return Trails.Result.err(
      new Trails.InternalError('Could not toggle floating Dashboard layer', {
        cause: error instanceof Error ? error : undefined,
      })
    );
  }
};
