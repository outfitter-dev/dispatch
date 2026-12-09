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
    if list_err then error(tostring(list_err)) end
    for _, session in ipairs(listed.sessions or {}) do
      local sid = session.session_id
      rex.call("session.attach", { session_id = sid })
      local blocks_res = rex.call("session.list_blocks", { session_id = sid })
      for _, block in ipairs(blocks_res and blocks_res.blocks or {}) do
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
    }
  end

  rex.call("session.attach", { session_id = found_sid })
  local proc = rex.call("com.superlogical.terminal.process", {
    block_id = block_id,
    session_id = found_sid,
  })
  local pid = nil
  local gen = nil
  local exited = false
  if proc then
    exited = proc.exited == true
    if proc.pid then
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
    elseif pid ~= nil then
      gen = tostring(pid)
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
});

const closeResponseSchema = z.object({ closed: z.boolean() });

export type RunRexCli = (args: readonly string[]) => { status: number | null };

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
    invoke?: (args: string[]) => unknown;
    runCli?: RunRexCli;
  }> = {}
): AgentStopClient => {
  const invoke = options.invoke ?? createRexInvoker(server);
  const runCli = options.runCli ?? defaultRunRexCli;
  let cachedCaps = options.capabilities;

  const getCaps = (): RexCapabilities => {
    cachedCaps ??= discoverRexCapabilities(server);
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
        return {
          blockId: parsed.block_id,
          found: parsed.found,
          instanceId: parsed.instance_id,
          processExited: parsed.process_exited,
          processGeneration: parsed.process_generation ?? null,
          processPid: parsed.process_pid ?? null,
          sessionId: parsed.session_id ?? null,
        };
      } catch {
        return null;
      }
    },

    sendGracefulExit: ({ blockId, sessionId }) => {
      const supportsSubmit = getCaps().features.sendSubmit;
      if (supportsSubmit) {
        const res = runCli([
          '--server',
          server,
          'send',
          '-s',
          sessionId,
          '-b',
          blockId,
          '--submit',
          '/exit',
        ]);
        return { method: 'send_submit', sent: res.status === 0 };
      }
      const sendText = runCli([
        '--server',
        server,
        'send',
        '-s',
        sessionId,
        '-b',
        blockId,
        '/exit',
      ]);
      if (sendText.status !== 0) {
        return { method: 'send_and_enter', sent: false };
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
