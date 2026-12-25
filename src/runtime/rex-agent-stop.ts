import { spawnSync } from 'node:child_process';

import { z } from 'zod';

import type { AgentStopClient, LiveProcessSnapshot } from './agent-stop.js';
import type { RexCapabilities } from './rex-capabilities.js';
import { discoverRexCapabilities } from './rex-capabilities.js';
import { createRexInvoker } from './rex-client.js';

const inspectStopTargetScript = `
  local block_id = rex.args.block_id
  local expected_instance = rex.args.instance_id
  local status, status_err = rex.call("server.status")
  if status_err then error(tostring(status_err)) end
  if expected_instance and status.instance_id ~= expected_instance then
    return {
      block_id = block_id,
      found = false,
      instance_id = status.instance_id,
      process_exited = false,
      process_generation = nil,
      process_pid = nil,
      session_id = nil,
      status = "inconclusive",
    }
  end

  local found_sid = nil
  local resolved, resolve_err = rex.call("target.resolve", {
    kinds = { "block" },
    queries = { block_id },
  })
  if not resolve_err and resolved and resolved.results and resolved.results[1] then
    local entry = resolved.results[1]
    if entry.status == "resolved" and entry.target and entry.target.block_id == block_id then
      found_sid = entry.target.session_id
    end
  end

  if not found_sid then
    local listed, list_err = rex.call("session.list")
    if list_err then
      return {
        block_id = block_id,
        found = false,
        instance_id = status.instance_id,
        process_exited = false,
        process_generation = nil,
        process_pid = nil,
        session_id = nil,
        status = "inconclusive",
      }
    end
    for _, session in ipairs(listed.sessions or {}) do
      local sid = session.session_id
      local _, attach_err = rex.call("session.attach", { session_id = sid })
      if attach_err then
        return {
          block_id = block_id,
          found = false,
          instance_id = status.instance_id,
          process_exited = false,
          process_generation = nil,
          process_pid = nil,
          session_id = nil,
          status = "inconclusive",
        }
      end
      local blocks_res, blocks_err = rex.call("session.list_blocks", { session_id = sid })
      if blocks_err or not blocks_res then
        return {
          block_id = block_id,
          found = false,
          instance_id = status.instance_id,
          process_exited = false,
          process_generation = nil,
          process_pid = nil,
          session_id = nil,
          status = "inconclusive",
        }
      end
      for _, block in ipairs(blocks_res.blocks or {}) do
        if block.block_id == block_id then
          found_sid = sid
          break
        end
      end
      if found_sid then break end
    end
  end

  if not found_sid then
    return {
      block_id = block_id,
      found = false,
      instance_id = status.instance_id,
      process_exited = true,
      process_generation = nil,
      process_pid = nil,
      session_id = nil,
      status = "absent",
    }
  end

  local _, attach_err = rex.call("session.attach", { session_id = found_sid })
  if attach_err then
    return {
      block_id = block_id,
      found = false,
      instance_id = status.instance_id,
      process_exited = false,
      process_generation = nil,
      process_pid = nil,
      session_id = nil,
      status = "inconclusive",
    }
  end
  local proc, proc_err = rex.call("com.superlogical.terminal.process", {
    args = {},
    block_id = block_id,
    session_id = found_sid,
  })
  local pid = nil
  local gen = nil
  local exited = false
  if not proc_err and proc then
    exited = proc.exited == true or (proc.child == nil and proc.last_exit ~= nil)
    if proc.child and proc.child.pid then
      pid = proc.child.pid
    elseif proc.pid then
      pid = proc.pid
    elseif proc.foreground and proc.foreground.pid then
      pid = proc.foreground.pid
    elseif proc.shell and proc.shell.pid then
      pid = proc.shell.pid
    end
    if proc.generation ~= nil then
      gen = tostring(proc.generation)
    elseif proc.started_at ~= nil then
      gen = tostring(proc.started_at)
    end
  end

  return {
    block_id = block_id,
    found = true,
    instance_id = status.instance_id,
    process_exited = exited,
    process_generation = gen,
    process_pid = pid,
    session_id = found_sid,
    status = "present",
  }
`;

const forceCloseScript = `
  local status, status_err = rex.call("server.status")
  if status_err then error(tostring(status_err)) end
  if rex.args.instance_id and status.instance_id ~= rex.args.instance_id then
    return { closed = false }
  end
  rex.call("session.attach", { session_id = rex.args.session_id })
  local _, close_err = rex.call("block.close", {
    block_id = rex.args.block_id,
    session_id = rex.args.session_id,
  })
  return { closed = close_err == nil }
`;

const inspectResponseSchema = z.object({
  block_id: z.string(),
  found: z.boolean(),
  instance_id: z.string(),
  process_exited: z.boolean(),
  process_generation: z.string().nullish(),
  process_pid: z.number().int().positive().nullish(),
  session_id: z.string().nullish(),
  status: z.enum(['absent', 'inconclusive', 'present']),
});

const closeResponseSchema = z.object({ closed: z.boolean() });

const readProcessStartTime = (pid: number): string | null => {
  const result = Bun.spawnSync(
    ['/bin/ps', '-ww', '-p', String(pid), '-o', 'lstart='],
    { maxBuffer: 4096, stderr: 'pipe', stdout: 'pipe', timeout: 1000 }
  );
  if (!result.success) {
    return null;
  }
  const value = result.stdout.toString().trim();
  return value.length > 0 ? value : null;
};

/** `status` is null when the command did not finish, such as on a timeout. */
export type RunRexCli = (args: readonly string[]) => { status: number | null };

/** Rex answered with a failure. A command that did not finish says nothing. */
const isRefusal = (status: number | null): boolean =>
  status !== null && status !== 0;

// Longer than the time the process gets, so a slow answer ends as an unfinished
// command and never as an exit code that looks like a refusal.
const REX_SEND_TIMEOUT = '30s';

const defaultRunRexCli: RunRexCli = (args) => {
  const result = spawnSync('rex', args, {
    encoding: 'utf-8',
    stdio: 'pipe',
    timeout: 10_000,
  });
  return { status: result.status };
};

export const createRexAgentStopClient = (
  server: string,
  options: Readonly<{
    capabilities?: RexCapabilities;
    discoverCapabilities?: () => RexCapabilities;
    invoke?: (args: string[]) => unknown;
    readStartTime?: (pid: number) => string | null;
    runCli?: RunRexCli;
  }> = {}
): AgentStopClient => {
  let cachedInvoke = options.invoke;
  const invoke = (args: string[]): unknown => {
    cachedInvoke ??= createRexInvoker(server);
    return cachedInvoke(args);
  };
  const runCli = options.runCli ?? defaultRunRexCli;
  const readStartTime = options.readStartTime ?? readProcessStartTime;
  let cachedCaps = options.capabilities;

  const getCaps = (): RexCapabilities => {
    cachedCaps ??= (
      options.discoverCapabilities ?? (() => discoverRexCapabilities(server))
    )();
    return cachedCaps;
  };

  return {
    forceCloseBlock: ({ blockId, expectedInstanceId, sessionId }) => {
      try {
        const raw = invoke([
          'do',
          '-e',
          forceCloseScript,
          '--args',
          JSON.stringify({
            block_id: blockId,
            instance_id: expectedInstanceId,
            session_id: sessionId,
          }),
          '--json',
        ]);
        const parsed = closeResponseSchema.safeParse(raw);
        return parsed.success && parsed.data.closed;
      } catch {
        return false;
      }
    },

    inspectTarget: ({
      blockId,
      expectedInstanceId,
    }): LiveProcessSnapshot | null => {
      try {
        const raw = invoke([
          'do',
          '-e',
          inspectStopTargetScript,
          '--args',
          JSON.stringify({
            block_id: blockId,
            instance_id: expectedInstanceId,
          }),
          '--json',
        ]);
        const parsed = inspectResponseSchema.parse(raw);
        const pid = parsed.process_pid ?? null;
        // Derive process start time via `/bin/ps` matching managed launch
        // generation format. Never fall back to raw PID as generation.
        const derivedGeneration =
          parsed.process_generation ??
          (pid !== null && !parsed.process_exited ? readStartTime(pid) : null);
        return {
          blockId: parsed.block_id,
          found: parsed.found,
          instanceId: parsed.instance_id,
          processExited: parsed.process_exited,
          processGeneration: derivedGeneration,
          processPid: pid,
          sessionId: parsed.session_id ?? null,
          status: parsed.status,
        };
      } catch {
        return null;
      }
    },

    prepareGracefulExit: () => {
      getCaps();
    },

    sendGracefulExit: ({ blockId, sessionId }) => {
      const supportsSubmit = getCaps().features.sendSubmit;
      if (supportsSubmit) {
        const res = runCli([
          '--server',
          server,
          '--timeout',
          REX_SEND_TIMEOUT,
          'send',
          '-s',
          sessionId,
          '-b',
          blockId,
          '--submit',
          '/exit',
        ]);
        return res.status === 0
          ? { method: 'send_submit', sent: true }
          : {
              method: 'send_submit',
              refused: isRefusal(res.status),
              sent: false,
            };
      }
      const sendText = runCli([
        '--server',
        server,
        '--timeout',
        REX_SEND_TIMEOUT,
        'send',
        '-s',
        sessionId,
        '-b',
        blockId,
        '/exit',
      ]);
      if (sendText.status !== 0) {
        return {
          method: 'send_and_enter',
          refused: isRefusal(sendText.status),
          sent: false,
        };
      }
      const sendEnter = runCli([
        '--server',
        server,
        'send-key',
        '-s',
        sessionId,
        '-b',
        blockId,
        'enter',
      ]);
      return { method: 'send_and_enter', sent: sendEnter.status === 0 };
    },
  };
};
