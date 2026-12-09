/** Write operations are CLI-only until explicitly enrolled in an MCP boundary. */
export const mcpTrailAllowlist = [
  'system.status',
  'agent.list',
  'agent.show',
  'event.list',
] as const;

/**
 * Full CLI/MCP parity allowlist for the bearer-authenticated Streamable HTTP
 * operator MCP endpoint (`DIS-147`). Never exposed without bearer token auth.
 */
export const operatorHttpMcpAllowlist = [
  'system.status',
  'agent.list',
  'agent.show',
  'event.list',
  'event.wait',
  'inbox.list',
  'message.show',
  'message.send',
  'runtime.agent.start',
  'runtime.agent.launch',
  'runtime.agent.attach',
  'runtime.agent.detach',
  'runtime.agent.focus',
  'runtime.agent.stop',
  'runtime.agent.output',
  'runtime.workspace.activity',
] as const;
