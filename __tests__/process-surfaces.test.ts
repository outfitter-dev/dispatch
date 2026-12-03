import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

interface JsonRpcResponse {
  readonly id?: number;
  readonly result?: unknown;
}

const appRoot = fileURLToPath(new URL('..', import.meta.url));

const runCli = (): { stderr: string; stdout: string; success: boolean } => {
  const result = Bun.spawnSync(['bun', 'bin/cli.ts', 'system', 'status'], {
    cwd: appRoot,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  return {
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
    success: result.success,
  };
};

const runMcp = async (): Promise<{
  readonly responses: JsonRpcResponse[];
  readonly stderr: string;
}> => {
  const process = Bun.spawn(['bun', 'bin/mcp.ts'], {
    cwd: appRoot,
    stderr: 'pipe',
    stdin: 'pipe',
    stdout: 'pipe',
  });
  const requests = [
    {
      id: 1,
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'dispatch-next-test', version: '0.1.0' },
        protocolVersion: '2025-06-18',
      },
    },
    {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    },
    { id: 2, jsonrpc: '2.0', method: 'tools/list', params: {} },
    {
      id: 3,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { arguments: {}, name: 'dispatch_next_system_status' },
    },
  ];
  process.stdin.write(
    `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`
  );
  process.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  expect(exitCode).toBe(0);
  return {
    responses: stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as JsonRpcResponse),
    stderr,
  };
};

describe('real surface processes', () => {
  test('runs the package bin directly with its declared interpreter', () => {
    const result = Bun.spawnSync(['./bin/cli.ts', 'system', 'status'], {
      cwd: appRoot,
      stderr: 'pipe',
      stdout: 'pipe',
    });

    expect(result.success).toBe(true);
    expect(result.stderr.toString()).toBe('');
    expect(JSON.parse(result.stdout.toString())).toEqual({
      implementationStatus: 'local-messaging',
      nativeRoutes: {
        claude: 'experimental-session-channel',
        codex: 'native-queue',
      },
      runtimeOwnership: 'external',
      service: 'dispatch-next',
    });
  });

  test('keeps CLI result JSON on stdout and diagnostics off stderr', () => {
    const result = runCli();

    expect(result.success).toBe(true);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      implementationStatus: 'local-messaging',
      nativeRoutes: {
        claude: 'experimental-session-channel',
        codex: 'native-queue',
      },
      runtimeOwnership: 'external',
      service: 'dispatch-next',
    });
  });

  test('serves initialize, tools/list, and tools/call over stdio', async () => {
    const { responses, stderr } = await runMcp();

    expect(stderr).toBe('');
    expect(
      responses.find((response) => response.id === 1)?.result
    ).toBeDefined();
    const toolList = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(responses.find((response) => response.id === 2)?.result);
    expect(toolList.tools.map((tool) => tool.name)).toEqual([
      'dispatch_next_system_status',
      'dispatch_next_agent_list',
      'dispatch_next_agent_show',
      'dispatch_next_event_list',
    ]);
    expect(
      responses.find((response) => response.id === 3)?.result
    ).toMatchObject({
      structuredContent: {
        implementationStatus: 'local-messaging',
        nativeRoutes: {
          claude: 'experimental-session-channel',
          codex: 'native-queue',
        },
        runtimeOwnership: 'external',
        service: 'dispatch-next',
      },
    });
  });
});
