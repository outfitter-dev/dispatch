import * as Trails from '@ontrails/core';
import { z } from 'zod';

import type { RexWorkspaceClient } from './rex-workspace.js';

const instanceSchema = z.object({ instance_id: z.string().min(1) });
const sessionSchema = z.object({
  label: z.string(),
  session_id: z.string().regex(/^session:.+/),
});
const inventorySchema = z.object({ sessions: z.array(sessionSchema) });
const createdSessionSchema = z.object({
  initial_windows: z
    .array(
      z.object({
        block_ids: z.tuple([z.string().regex(/^block:.+/)]),
        window_id: z.string().regex(/^window:.+/),
      })
    )
    .max(1)
    .default([]),
  session_id: sessionSchema.shape.session_id,
});

// Rex keeps the control connection open for the lifetime of a Lua script.
// If the server exits after the check, the create cannot reach its replacement.
const createWorkspaceScript = `
  local server = rex.call("server.status")
  if server.instance_id ~= rex.args.instance_id then
    return { skipped = true }
  end
  if rex.args.windowless then
    return rex.call("session.create", { label = rex.args.label })
  end
  local cmd = rex.args.starter_command
  if type(cmd) ~= "table" or #cmd == 0 then
    cmd = { "/usr/bin/true" }
  end
  return rex.call("session.create", {
    label = rex.args.label,
    initial_windows = {{
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        options = {
          command = cmd,
          login = false,
          shell = "none",
          exit = { on_completion = false },
        },
      }},
    }},
  })
`;

export const createRexInvoker = (
  server: string,
  options: Readonly<{ timeoutMs?: number }> = {}
) => {
  const executable = Bun.which('rex');
  if (executable === null) {
    throw new Trails.NotFoundError('Rex executable is unavailable on PATH');
  }
  const rexTimeoutMs = Math.max(1000, options.timeoutMs ?? 3000);
  const rexTimeoutFlag = `${Math.ceil(rexTimeoutMs / 1000)}s`;
  const spawnTimeoutMs = rexTimeoutMs + 1000;
  return (args: string[]): unknown => {
    const process = Bun.spawnSync(
      [
        executable,
        '-S',
        server,
        '--autostart=false',
        '--timeout',
        rexTimeoutFlag,
        ...args,
      ],
      {
        maxBuffer: 1024 * 1024,
        stderr: 'pipe',
        stdout: 'pipe',
        timeout: spawnTimeoutMs,
      }
    );
    if (!process.success) {
      throw new Error('Rex command did not complete successfully');
    }
    return JSON.parse(process.stdout.toString());
  };
};

export type RexWorkspaceClientOptions = Readonly<{
  invoke?: (args: string[]) => unknown;
  starterCommand?: readonly string[];
  /** Creates the session without any window, so `starterCommand` is unused. */
  windowless?: boolean;
}>;

const normalizeStarterCommand = (
  starterCommand: readonly string[] | undefined
): readonly string[] => {
  if (starterCommand === undefined) {
    return ['/usr/bin/true'];
  }
  if (
    starterCommand.length === 0 ||
    starterCommand.some((arg) => arg.length === 0 || arg.includes('\0'))
  ) {
    throw new Trails.ValidationError(
      'starterCommand must be a non-empty array of non-empty arguments without NUL bytes'
    );
  }
  return [...starterCommand];
};

export const createRexWorkspaceClient = (
  server: string,
  options: RexWorkspaceClientOptions = {}
): RexWorkspaceClient => {
  const starterCommand = normalizeStarterCommand(options.starterCommand);
  const windowless = options.windowless ?? false;
  const invoke = options.invoke ?? createRexInvoker(server);
  return {
    create: (label, expectedInstance) => {
      const receipt = invoke([
        'do',
        '-e',
        createWorkspaceScript,
        '--args',
        JSON.stringify({
          instance_id: expectedInstance,
          label,
          starter_command: starterCommand,
          windowless,
        }),
        '--json',
      ]);
      if (z.object({ skipped: z.literal(true) }).safeParse(receipt).success) {
        return null;
      }
      const session = createdSessionSchema.parse(receipt);
      const [starter] = session.initial_windows;
      if (starter === undefined) {
        if (!windowless) {
          throw new Error('Rex created the session without its starter window');
        }
        return {
          id: session.session_id,
          starterBlockId: null,
          starterWindowId: null,
        };
      }
      return {
        id: session.session_id,
        starterBlockId: starter.block_ids[0],
        starterWindowId: starter.window_id,
      };
    },
    instance: () =>
      instanceSchema.parse(invoke(['whoami', '--json'])).instance_id,
    sessions: () =>
      inventorySchema
        .parse(invoke(['session', 'ls', '--json']))
        .sessions.map((session) => ({
          id: session.session_id,
          label: session.label,
        })),
  };
};
