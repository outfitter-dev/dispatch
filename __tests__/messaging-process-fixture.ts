import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const directories: string[] = [];
const processDeadlineMs = 10_000;

export const senderNativeId = '018f1f04-95d1-7b31-b90f-fdfb913ad650';
export const recipientNativeId = '018f1f04-95d1-7b31-b90f-fdfb913ad651';

export const stationSchema = z.object({ id: z.string(), name: z.string() });
const registrationSchema = z.object({
  canonicalConversationId: z.string(),
});
const authorizationSchema = z.object({
  binding: z.object({ generation: z.number().int() }),
});
export const messageSchema = z.object({
  body: z.string(),
  id: z.string(),
  recipientActorId: z.string(),
  replyTo: z.string().nullable(),
  senderActorId: z.string(),
});
export const factSchema = z.object({
  actorId: z.string(),
  factType: z.enum(['ack', 'read', 'reply']),
  messageId: z.string(),
  provenance: z.object({
    kind: z.enum(['native_tool', 'operator', 'provider_evidence']),
    reference: z.string(),
  }),
  relatedMessageId: z.string().nullable(),
});
const rpcResponseSchema = z.object({
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  id: z.number().optional(),
  result: z.unknown().optional(),
});
export const toolCallResultSchema = z.object({
  content: z.array(z.object({ text: z.string(), type: z.string() })),
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
});

type RpcCall = Readonly<{ arguments: object; name: string }>;

export const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-messaging-process-'));
  directories.push(directory);
  return join(directory, 'dispatch.sqlite');
};

export const cleanMessagingProcessDirectories = (): void => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
};

export const runCli = (database: string, args: readonly string[]): unknown => {
  const result = Bun.spawnSync(['bun', 'bin/cli.ts', ...args], {
    cwd: appRoot,
    env: { ...process.env, DISPATCH_NEXT_DB: database },
    stderr: 'pipe',
    stdout: 'pipe',
    timeout: processDeadlineMs,
  });
  const stderr = result.stderr.toString();
  if (!result.success) {
    throw new Error(`CLI failed (${args.join(' ')}): ${stderr}`);
  }
  expect(stderr).toBe('');
  return JSON.parse(result.stdout.toString());
};

export const runMcp = async (
  database: string,
  entrypoint: 'bin/mcp-actor.ts' | 'bin/mcp.ts',
  calls: readonly RpcCall[],
  environment: Readonly<Record<string, string>> = {}
) => {
  const subprocess = Bun.spawn(['bun', entrypoint], {
    cwd: appRoot,
    env: {
      ...process.env,
      ...environment,
      DISPATCH_NEXT_DB: database,
    },
    stderr: 'pipe',
    stdin: 'pipe',
    stdout: 'pipe',
    timeout: processDeadlineMs,
  });
  const requests = [
    {
      id: 1,
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'messaging-process-test', version: '0.1.0' },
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
  subprocess.stdin.write(
    `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`
  );
  subprocess.stdin.end();

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  expect(exitCode).toBe(0);
  expect(stderr).toBe('');
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => rpcResponseSchema.parse(JSON.parse(line)));
};

export const resultFor = (
  responses: readonly z.infer<typeof rpcResponseSchema>[],
  id: number
) => responses.find((response) => response.id === id)?.result;

export const actorEnvironment = (
  actorId: string,
  generation: number
): Readonly<Record<string, string>> => ({
  DISPATCH_NEXT_ACTOR_GENERATION: String(generation),
  DISPATCH_NEXT_ACTOR_ID: actorId,
  DISPATCH_NEXT_ACTOR_NATIVE_ID: recipientNativeId,
  DISPATCH_NEXT_ACTOR_PROFILE: 'default',
  DISPATCH_NEXT_ACTOR_PROVIDER: 'claude',
});

export const register = (
  database: string,
  stationId: string,
  alias: string,
  nativeSessionId: string,
  provider: 'claude' | 'codex'
) =>
  registrationSchema.parse(
    runCli(database, [
      'agent',
      'register',
      '--alias',
      alias,
      '--native-session-id',
      nativeSessionId,
      '--profile-key',
      'default',
      '--provider',
      provider,
      '--station-id',
      stationId,
    ])
  ).canonicalConversationId;

export const authorize = (
  database: string,
  stationId: string,
  actorId: string,
  nativeSessionId: string,
  provider: 'claude' | 'codex',
  expectedGeneration: number,
  association: readonly string[] = []
) =>
  authorizationSchema.parse(
    runCli(database, [
      'agent',
      'authorize',
      '--canonical-conversation-id',
      actorId,
      '--confirm',
      '--expected-generation',
      String(expectedGeneration),
      '--native-session-id',
      nativeSessionId,
      '--operator-reference',
      `test:authorize:${actorId}:${expectedGeneration}`,
      '--profile-key',
      'default',
      '--provider',
      provider,
      '--station-id',
      stationId,
      ...association,
    ])
  ).binding.generation;
