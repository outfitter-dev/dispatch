/** Write operations are CLI-only until explicitly enrolled in an MCP boundary. */
export const mcpTrailAllowlist = [
  'system.status',
  'agent.list',
  'agent.show',
  'event.list',
] as const;
