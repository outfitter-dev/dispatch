import * as Trails from '@ontrails/core';

import {
  DEFAULT_OPERATOR_MCP_HOST,
  DEFAULT_OPERATOR_MCP_PORT,
} from '../http/operator-mcp-defaults.js';
import { validateBindHostname } from '../http/operator-mcp.js';

export type RexForwardConfig = Readonly<{
  localHost?: string;
  localPort: number;
  remoteHost?: string;
  remotePort: number;
  server: string;
}>;

const validatePort = (
  port: number,
  label: string
): Trails.Result<number, Trails.ValidationError> => {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `${label} must be an integer between 1 and 65535`
      )
    );
  }
  return Trails.Result.ok(port);
};

/**
 * Builds the `rex forward` argv for tunneling a remote worker host's
 * loopback-bound Streamable HTTP MCP server (`127.0.0.1:<remotePort>`) to
 * local loopback (`127.0.0.1:<localPort>`) over Rex's private transport.
 */
export const buildRexForwardArgs = (
  config: RexForwardConfig
): Trails.Result<readonly string[], Trails.ValidationError> => {
  if (config.server.trim().length === 0) {
    return Trails.Result.err(
      new Trails.ValidationError('Rex server label or endpoint is required')
    );
  }
  const localPort = validatePort(config.localPort, 'localPort');
  if (localPort.isErr()) {
    return localPort;
  }
  const remotePort = validatePort(config.remotePort, 'remotePort');
  if (remotePort.isErr()) {
    return remotePort;
  }
  const localHost = validateBindHostname(
    config.localHost ?? DEFAULT_OPERATOR_MCP_HOST
  );
  if (localHost.isErr()) {
    return localHost;
  }
  const remoteHost = validateBindHostname(
    config.remoteHost ?? DEFAULT_OPERATOR_MCP_HOST
  );
  if (remoteHost.isErr()) {
    return remoteHost;
  }
  return Trails.Result.ok([
    '--server',
    config.server.trim(),
    'forward',
    '-L',
    `${localHost.value}:${localPort.value}:${remoteHost.value}:${remotePort.value}`,
  ]);
};

export const buildCodexHttpMcpSetupArgs = (input: {
  bearerTokenEnvVar?: string;
  name?: string;
  url: string;
}): readonly string[] => [
  'mcp',
  'add',
  input.name ?? 'dispatch-mini',
  '--url',
  input.url,
  '--bearer-token-env-var',
  input.bearerTokenEnvVar ?? 'DISPATCH_MCP_BEARER_TOKEN',
];

export const buildClaudeHttpMcpSetupArgs = (input: {
  bearerTokenEnvVar?: string;
  name?: string;
  url: string;
}): readonly string[] => {
  const envVar = input.bearerTokenEnvVar ?? 'DISPATCH_MCP_BEARER_TOKEN';
  return [
    'mcp',
    'add',
    '--transport',
    'http',
    input.name ?? 'dispatch-mini',
    input.url,
    '--header',
    `Authorization: Bearer \${${envVar}}`,
  ];
};

export const defaultOperatorMcpUrl = (
  hostname = DEFAULT_OPERATOR_MCP_HOST,
  port = DEFAULT_OPERATOR_MCP_PORT
): string => {
  const formattedHost =
    hostname.includes(':') && !hostname.startsWith('[')
      ? `[${hostname}]`
      : hostname;
  return `http://${formattedHost}:${port}/mcp`;
};
