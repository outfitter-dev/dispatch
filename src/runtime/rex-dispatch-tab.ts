import { join } from 'node:path';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import type { IdentityStore } from '../store/identity/store.js';
import { createRexInvoker } from './rex-client.js';
import { recordWorkspaceStarter } from './rex-workspace.js';
import type { OwnedWorkspace } from './rex-workspace.js';

export const DISPATCH_TAB_LABEL = 'Dispatch';
/** Marks the TUI's own block, so a renamed tab is still recognized. */
export const DISPATCH_TAB_BLOCK_LABEL = 'dispatch-tui';

const openTabScript = `
  local function must(method, args)
    local res, err = rex.call(method, args or {})
    if err then error(method .. ": " .. tostring(err)) end
    return res
  end

  local args = rex.args
  if must("server.status").instance_id ~= args.instance_id then
    return { error = "instance_mismatch" }
  end
  local attached = rex.call("session.attach", { session_id = args.session_id })
  if not attached then
    return { error = "session_not_found" }
  end
  local view = must("session.view", { session_id = args.session_id })
  if view.label ~= args.session_label then
    return { error = "session_renamed" }
  end

  local starter_placed = false
  local existing = nil
  local listed = must("session.list_blocks", { session_id = args.session_id })
  for _, blk in ipairs(listed.blocks or {}) do
    if blk.placement == "placed" and blk.window_id then
      if blk.block_id == args.starter_block_id then
        starter_placed = true
      end
      if blk.label == args.block_label and not existing then
        existing = blk
      end
    end
  end

  if existing then
    if args.focus then
      must("session.focus_block", {
        block_id = existing.block_id,
        session_id = args.session_id,
      })
    end
    return {
      action = "existing",
      block_id = existing.block_id,
      starter_placed = starter_placed,
      window_id = existing.window_id,
    }
  end

  -- Two callers that saw the same session revision get the same tab.
  local created = must("session.new_window", {
    focus = args.focus,
    idempotency_key = "dispatch-tab-" .. args.session_id .. "-" .. tostring(view.revision),
    layout = { block = {
      flavor = "com.superlogical.terminal.shell",
      label = args.block_label,
      options = {
        command = args.command,
        exit = { on_completion = true, quick_exit_threshold_ms = 0 },
        login = false,
        shell = "none",
      },
    }},
    session_id = args.session_id,
    window_label = args.window_label,
  })
  return {
    action = "opened",
    block_id = created.block_ids[1],
    starter_placed = starter_placed,
    window_id = created.window_id,
  }
`;

const refusalSchema = z.object({
  error: z.enum(['instance_mismatch', 'session_not_found', 'session_renamed']),
});

const tabSchema = z.object({
  action: z.enum(['existing', 'opened']),
  block_id: z.string().regex(/^block:.+/),
  starter_placed: z.boolean(),
  window_id: z.string().regex(/^window:.+/),
});

export type DispatchTab = Readonly<{
  action: 'existing' | 'opened';
  blockId: string;
  windowId: string;
}>;

export type OpenDispatchTabOptions = Readonly<{
  command?: readonly string[];
  /** Brings the tab forward. Rex always shows the first tab of a session. */
  focus?: boolean;
  invoke?: (args: string[]) => unknown;
}>;

const databasePath = (identity: IdentityStore): string | undefined => {
  const main = identity
    .databaseConnection()
    .query<{ file: string; name: string }, []>('PRAGMA database_list')
    .all()
    .find((row) => row.name === 'main');
  return main === undefined || main.file.length === 0 ? undefined : main.file;
};

/** Runs the TUI script itself, because `dispatch tui` may open this tab. */
const tabCommand = (
  identity: IdentityStore,
  workspace: OwnedWorkspace
): readonly string[] => {
  const dbPath = databasePath(identity);
  return [
    process.execPath,
    join(import.meta.dirname, '../../bin/tui.ts'),
    '--server',
    workspace.server,
    '--host-id',
    workspace.hostId,
    // The Rex server supplies the pane's environment, not this process.
    ...(dbPath === undefined ? [] : ['--db', dbPath]),
  ];
};

/** Opens the labeled TUI tab in the owned session, or reuses the open one. */
export const openDispatchTab = (
  identity: IdentityStore,
  workspace: OwnedWorkspace,
  options: OpenDispatchTabOptions = {}
): Trails.Result<DispatchTab, Trails.TrailsError> => {
  try {
    const invoke = options.invoke ?? createRexInvoker(workspace.server);
    const raw = invoke([
      'do',
      '-e',
      openTabScript,
      '--args',
      JSON.stringify({
        block_label: DISPATCH_TAB_BLOCK_LABEL,
        command: options.command ?? tabCommand(identity, workspace),
        focus: options.focus ?? false,
        instance_id: workspace.instanceId,
        session_id: workspace.sessionId,
        session_label: workspace.sessionLabel,
        starter_block_id: workspace.starterBlockId,
        window_label: DISPATCH_TAB_LABEL,
      }),
      '--json',
    ]);
    if (refusalSchema.safeParse(raw).success) {
      return Trails.Result.err(
        new Trails.ConflictError(
          'The recorded Rex workspace no longer matches the live server and session.'
        )
      );
    }
    const tab = tabSchema.parse(raw);
    if (!tab.starter_placed) {
      recordWorkspaceStarter(identity, workspace, {
        blockId: tab.block_id,
        windowId: tab.window_id,
      });
    }
    return Trails.Result.ok({
      action: tab.action,
      blockId: tab.block_id,
      windowId: tab.window_id,
    });
  } catch (error) {
    return Trails.Result.err(
      error instanceof Trails.TrailsError
        ? error
        : new Trails.InternalError('Could not open the Dispatch tab in Rex')
    );
  }
};
