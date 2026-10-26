import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { openIdentityStore } from '../src/store/identity/store.js';
import type { NativeKey } from '../src/store/identity/types.js';
import { ObservationStore } from '../src/store/observations/store.js';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const directories: string[] = [];

const rpcResponseSchema = z.object({
  id: z.number().optional(),
  result: z.unknown().optional(),
});

const toolCallResultSchema = z.object({
  content: z.array(z.object({ text: z.string(), type: z.string() })),
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});

const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-inspection-process-'));
  directories.push(directory);
  const database = join(directory, 'dispatch.sqlite');
  const identity = openIdentityStore(database).unwrap();
  const station = identity.ensureStation({ name: 'Studio' }).unwrap();
  const nativeKey: NativeKey = {
    nativeConversationId: 'native-radio-test',
    profileKey: 'default',
    provider: 'codex',
    stationId: station.id,
  };
  const { conversation } = identity.registerConversation(nativeKey).unwrap();
  identity
    .bindRuntime({
      ...nativeKey,
      conversationId: conversation.id,
      expectedGeneration: 0,
      processPid: 4242,
      rexBlockId: 'block-reviewer',
      rexInstanceId: 'instance-studio',
      rexServer: 'studio-rex',
      rexSessionId: 'radio-test',
    })
    .unwrap();
  new ObservationStore(identity)
    .recordNativeObservation({
      envelope: {
        captured_at: '2099-10-26T22:00:00.000Z',
        hook_event_name: 'SessionStart',
        schema_version: 1,
        session_id: nativeKey.nativeConversationId,
        source: 'codex',
      },
      nativeKey,
    })
    .unwrap();
  identity.close();
  return { conversationId: conversation.id, database };
};

const runCli = (database: string, args: string[]) => {
  const result = Bun.spawnSync(['bun', 'bin/cli.ts', ...args], {
    cwd: appRoot,
    env: { ...process.env, DISPATCH_NEXT_DB: database },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  return {
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
    success: result.success,
  };
};

const runMcp = async (
  database: string,
  calls: readonly Readonly<{ arguments: object; name: string }>[]
) => {
  const process = Bun.spawn(['bun', 'bin/mcp.ts'], {
    cwd: appRoot,
    env: { ...globalThis.process.env, DISPATCH_NEXT_DB: database },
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
        clientInfo: { name: 'inspection-test', version: '0.1.0' },
        protocolVersion: '2025-06-18',
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { id: 2, jsonrpc: '2.0', method: 'tools/list', params: {} },
    ...calls.map((call, index) => ({
      id: index + 3,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: call,
    })),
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
  expect(stderr).toBe('');
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => rpcResponseSchema.parse(JSON.parse(line)));
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('real inspection processes', () => {
  test('returns identical typed agent and event reads over CLI and MCP', async () => {
    const { conversationId, database } = fixture();
    const cliAgent = runCli(database, [
      'agent',
      'show',
      '--id',
      conversationId,
    ]);
    const cliEvents = runCli(database, [
      'event',
      'list',
      '--agent-id',
      conversationId,
    ]);
    expect(cliAgent.success).toBe(true);
    expect(cliEvents.success).toBe(true);
    expect(cliAgent.stderr).toBe('');
    expect(cliEvents.stderr).toBe('');

    const responses = await runMcp(database, [
      {
        arguments: { id: conversationId },
        name: 'dispatch_next_agent_show',
      },
      {
        arguments: { agentId: conversationId },
        name: 'dispatch_next_event_list',
      },
    ]);
    const tools = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(responses.find((response) => response.id === 2)?.result);
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      'dispatch_next_system_status',
      'dispatch_next_agent_list',
      'dispatch_next_agent_show',
      'dispatch_next_event_list',
    ]);
    const mcpAgent = toolCallResultSchema.parse(
      responses.find((response) => response.id === 3)?.result
    );
    const mcpEvents = toolCallResultSchema.parse(
      responses.find((response) => response.id === 4)?.result
    );
    expect(mcpAgent.isError).not.toBe(true);
    expect(mcpEvents.isError).not.toBe(true);
    expect(mcpAgent.structuredContent).toEqual(JSON.parse(cliAgent.stdout));
    expect(mcpEvents.structuredContent).toEqual(JSON.parse(cliEvents.stdout));
    expect(mcpAgent.structuredContent).toMatchObject({
      agent: {
        capabilities: {
          delivery: {
            readiness: 'requires-preflight',
            requiresManage: true,
            route: 'codex-queue',
            scope: 'local-default-profile',
          },
          inspection: true,
        },
        runtimeBinding: { rexSessionId: 'radio-test' },
      },
    });
  });

  test('renders empty and overlong cursors with recovery on both processes', async () => {
    const { conversationId, database } = fixture();
    const overlong = 'x'.repeat(1025);
    const cliResults = [
      runCli(database, ['agent', 'list', '--cursor', '']),
      runCli(database, ['agent', 'list', '--cursor', overlong]),
      runCli(database, [
        'event',
        'list',
        '--agent-id',
        conversationId,
        '--cursor',
        '',
      ]),
      runCli(database, [
        'event',
        'list',
        '--agent-id',
        conversationId,
        '--cursor',
        overlong,
      ]),
    ];
    for (const cli of cliResults) {
      expect(cli.success).toBe(false);
      expect(cli.stdout).toBe('');
      expect(cli.stderr).toContain('restart from the first page');
    }

    const responses = await runMcp(database, [
      {
        arguments: { cursor: '' },
        name: 'dispatch_next_agent_list',
      },
      {
        arguments: { cursor: overlong },
        name: 'dispatch_next_agent_list',
      },
      {
        arguments: { agentId: conversationId, cursor: '' },
        name: 'dispatch_next_event_list',
      },
      {
        arguments: { agentId: conversationId, cursor: overlong },
        name: 'dispatch_next_event_list',
      },
    ]);
    for (const id of [3, 4, 5, 6]) {
      const mcp = toolCallResultSchema.parse(
        responses.find((response) => response.id === id)?.result
      );
      expect(mcp.isError).toBe(true);
      expect(mcp.content[0]?.text).toContain('restart from the first page');
    }
  });
});
