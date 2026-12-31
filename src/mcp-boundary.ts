/** Write operations are CLI-only until explicitly enrolled in an MCP boundary. */
export const mcpTrailAllowlist = [
  'system.status',
  'agent.list',
  'agent.show',
  'event.list',
] as const;

/**
 * Allowlist for the bearer-authenticated Streamable HTTP operator MCP endpoint
 * (`DIS-147`). Never exposed without bearer token auth. Operator messaging is
 * CLI-only: it speaks for an agent, and a token does not say which one.
 */
export const operatorHttpMcpAllowlist = [
  'system.status',
  'system.usage',
  'agent.list',
  'agent.show',
  'event.list',
  'event.wait',
  'history.query',
  'session.notify',
  'runtime.agent.start',
  'runtime.agent.launch',
  'runtime.agent.attach',
  'runtime.agent.detach',
  'runtime.agent.focus',
  'runtime.agent.stop',
  'runtime.agent.output',
  'runtime.workspace.activity',
] as const;
