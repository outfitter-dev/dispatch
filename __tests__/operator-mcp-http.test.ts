import { describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveMcpToolName } from '@ontrails/core';

import { registerAgent } from '../src/admin/store.js';
import { enrollClaudeProjectTarget } from '../src/delivery/claude-project-targets.js';
import {
  startOperatorMcpHttpServer,
  validateBindHostname,
  verifyBearerToken,
} from '../src/http/operator-mcp.js';
import { operatorHttpMcpAllowlist } from '../src/mcp-boundary.js';
import {
  buildClaudeHttpMcpSetupArgs,
  buildCodexHttpMcpSetupArgs,
  buildRexForwardArgs,
} from '../src/runtime/rex-tunnel.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';

const TEST_BEARER_TOKEN = 'dispatch-test-bearer-token-0123456789abcdef';
const WORKER_UUID = '018f1f04-95d1-7b31-b90f-fdfb913ad951';

const parseMcpResponseBody = async (
  response: Response
): Promise<Record<string, unknown>> => {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((line) => line.length > 0);
    const last = dataLines.at(-1);
    if (last === undefined) {
      throw new Error(`Empty SSE stream response: ${text}`);
    }
    return JSON.parse(last) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
};

const postMcpJsonRpc = async (
  url: string,
  payload: Record<string, unknown>,
  options: { bearerToken?: string; sessionId?: string } = {}
): Promise<{
  body: Record<string, unknown>;
  sessionId: string | null;
  status: number;
}> => {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  if (options.bearerToken !== undefined) {
    headers.authorization = `Bearer ${options.bearerToken}`;
  }
  if (options.sessionId !== undefined) {
    headers['mcp-session-id'] = options.sessionId;
  }
  const response = await fetch(url, {
    body: JSON.stringify(payload),
    headers,
    method: 'POST',
  });
  const sessionId = response.headers.get('mcp-session-id');
  const body =
    response.status === 202 ? {} : await parseMcpResponseBody(response);
  return { body, sessionId, status: response.status };
};

describe('Bearer-authenticated Streamable HTTP operator MCP and Rex tunneling (DIS-147)', () => {
  test('enforces timing-safe bearer verification and refuses wildcard bind addresses', async () => {
    expect(
      await verifyBearerToken(`Bearer ${TEST_BEARER_TOKEN}`, TEST_BEARER_TOKEN)
    ).toBe(true);
    expect(await verifyBearerToken(null, TEST_BEARER_TOKEN)).toBe(false);
    expect(
      await verifyBearerToken('Basic dXNlcjpwYXNz', TEST_BEARER_TOKEN)
    ).toBe(false);
    expect(await verifyBearerToken('Bearer short', TEST_BEARER_TOKEN)).toBe(
      false
    );
    expect(
      await verifyBearerToken(
        `Bearer ${TEST_BEARER_TOKEN.slice(0, -1)}X`,
        TEST_BEARER_TOKEN
      )
    ).toBe(false);

    expect(validateBindHostname('127.0.0.1').isOk()).toBe(true);
    expect(validateBindHostname('100.64.0.12').isOk()).toBe(true);
    expect(validateBindHostname('0.0.0.0').isErr()).toBe(true);
    expect(validateBindHostname('::').isErr()).toBe(true);
    expect(validateBindHostname('[::]').isErr()).toBe(true);
  });

  test('authenticates the configured token when it was read with surrounding whitespace', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const server = startOperatorMcpHttpServer({
      bearerToken: ` ${TEST_BEARER_TOKEN}\n`,
      identity,
      port: 0,
    }).unwrap();
    try {
      const initialize = {
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'token-test', version: '1' },
          protocolVersion: '2025-06-18',
        },
      };
      const accepted = await postMcpJsonRpc(server.mcpUrl, initialize, {
        bearerToken: TEST_BEARER_TOKEN,
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body.error).toBeUndefined();
      const refused = await postMcpJsonRpc(server.mcpUrl, initialize, {
        bearerToken: `${TEST_BEARER_TOKEN}x`,
      });
      expect(refused.status).toBe(401);
    } finally {
      await server.stop();
      identity.close();
    }
  });

  test('builds valid rex forward and Codex/Claude HTTP MCP setup commands', () => {
    const fwd = buildRexForwardArgs({
      localPort: 7820,
      remotePort: 7820,
      server: 'mini',
    }).unwrap();
    expect(fwd).toEqual([
      '--server',
      'mini',
      'forward',
      '-L',
      '127.0.0.1:7820:127.0.0.1:7820',
    ]);
    expect(
      buildRexForwardArgs({
        localHost: '0.0.0.0',
        localPort: 7820,
        remotePort: 7820,
        server: 'mini',
      }).isErr()
    ).toBe(true);

    expect(
      buildCodexHttpMcpSetupArgs({ url: 'http://127.0.0.1:7820/mcp' })
    ).toContain('--bearer-token-env-var');
    expect(
      buildClaudeHttpMcpSetupArgs({ url: 'http://127.0.0.1:7820/mcp' })
    ).toContain('--transport');
  });

  test('serves the operator tools over Streamable HTTP for both Codex CLI and Claude Code bearer clients', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const observations = new ObservationStore(identity);
    const host = identity.ensureHost({ name: 'local' }).unwrap();
    const worker = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: WORKER_UUID,
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();

    // Seed a completed turn so event.wait matches 'done'.
    const nowIso = new Date().toISOString();
    const nativeKey = {
      hostId: host.id,
      nativeConversationId: WORKER_UUID,
      profileKey: 'default',
      provider: 'codex' as const,
    };
    observations
      .recordNativeObservation({
        envelope: {
          captured_at: nowIso,
          hook_event_name: 'UserPromptSubmit',
          schema_version: 1,
          session_id: WORKER_UUID,
          source: 'codex',
        },
        nativeKey,
      })
      .unwrap();
    observations
      .recordNativeObservation({
        envelope: {
          captured_at: nowIso,
          hook_event_name: 'Stop',
          schema_version: 1,
          session_id: WORKER_UUID,
          source: 'codex',
        },
        nativeKey,
      })
      .unwrap();

    const server = startOperatorMcpHttpServer({
      bearerToken: TEST_BEARER_TOKEN,
      hostname: '127.0.0.1',
      identity,
      port: 0,
    }).unwrap();

    try {
      // 1. Missing and wrong bearer tokens are refused with 401.
      const missingAuth = await postMcpJsonRpc(server.mcpUrl, {
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/list',
      });
      expect(missingAuth.status).toBe(401);

      const wrongAuth = await postMcpJsonRpc(
        server.mcpUrl,
        { id: 2, jsonrpc: '2.0', method: 'tools/list' },
        { bearerToken: 'wrong-bearer-token-0123456789abcdef' }
      );
      expect(wrongAuth.status).toBe(401);

      // 2. Codex CLI-style Streamable HTTP client (bearer token from env).
      const codexInit = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'codex-cli', version: '0.172.0' },
            protocolVersion: '2025-03-26',
          },
        },
        { bearerToken: TEST_BEARER_TOKEN }
      );
      expect(codexInit.status).toBe(200);
      expect(codexInit.body.error).toBeUndefined();

      const toolsRes = await postMcpJsonRpc(
        server.mcpUrl,
        { id: 2, jsonrpc: '2.0', method: 'tools/list', params: {} },
        {
          bearerToken: TEST_BEARER_TOKEN,
          sessionId: codexInit.sessionId ?? undefined,
        }
      );
      expect(toolsRes.status).toBe(200);
      const resultObj = toolsRes.body.result as {
        tools: { name: string }[];
      };
      const toolNames = new Set(resultObj.tools.map((t) => t.name));
      for (const expectedTrail of operatorHttpMcpAllowlist) {
        const expectedToolName = deriveMcpToolName(
          'dispatch-next',
          expectedTrail
        );
        expect(toolNames.has(expectedToolName)).toBe(true);
      }
      // Operator messaging speaks for an agent and is CLI-only, so it is not offered.
      for (const refused of ['inbox.list', 'message.show', 'message.send']) {
        expect(toolNames.has(deriveMcpToolName('dispatch-next', refused))).toBe(
          false
        );
      }

      // 3. Claude Code-style HTTP MCP client calling event.wait + runtime.agent.output.
      const claudeInit = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 10,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'claude-code', version: '2.1.0' },
            protocolVersion: '2025-03-26',
          },
        },
        { bearerToken: TEST_BEARER_TOKEN }
      );
      expect(claudeInit.status).toBe(200);
      const claudeSid = claudeInit.sessionId ?? undefined;

      const waitToolName = deriveMcpToolName('dispatch-next', 'event.wait');
      const waitCall = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 12,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            arguments: {
              agentId: worker.canonicalConversationId,
              timeoutMs: 100,
              until: ['done'],
            },
            name: waitToolName,
          },
        },
        { bearerToken: TEST_BEARER_TOKEN, sessionId: claudeSid }
      );
      expect(waitCall.status).toBe(200);
      const waitPayload = JSON.stringify(waitCall.body.result);
      expect(waitPayload).toContain('"matched":true');
      expect(waitPayload).toContain('"completionSeq":1');

      // 4. Remote transcript mode refuses unenrolled paths outside observation records.
      const outputToolName = deriveMcpToolName(
        'dispatch-next',
        'runtime.agent.output'
      );
      const deniedOutput = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 13,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            arguments: {
              mode: 'transcript',
              transcriptPath: '/etc/hosts',
            },
            name: outputToolName,
          },
        },
        { bearerToken: TEST_BEARER_TOKEN, sessionId: claudeSid }
      );
      expect(deniedOutput.status).toBe(200);
      const deniedResult = deniedOutput.body.result as { isError?: boolean };
      expect(deniedResult.isError).toBe(true);
    } finally {
      await server.stop();
      identity.close();
    }
  });

  test('persists session notifications through the real CLI and authenticated operator MCP', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-notify-surface-'));
    const database = join(directory, 'dispatch.sqlite');
    const identity = openIdentityStore(database).unwrap();
    identity.ensureHost({ name: 'other-notification-host' }).unwrap();
    const host = identity.ensureHost({ name: 'notification-test' }).unwrap();
    writeFileSync(
      join(directory, 'config.json'),
      JSON.stringify({ hostName: host.name })
    );
    const source = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: WORKER_UUID,
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
    const target = enrollClaudeProjectTarget(identity, {
      expectedGeneration: 0,
      hostId: host.id,
      nativeSessionId: 'session_0000000000000000000001',
      operatorReference: 'synthetic/notification-test',
      projectId: 'chan_0000000000000000000001',
      role: 'thread',
      threadId: 'cmsg_0000000000000000000001',
    }).unwrap();
    let closeServer: (() => Promise<void>) | undefined;
    const show = { action: 'show', subscriptionId: 'test-watch' };
    const complete = {
      action: 'complete',
      operationKey: 'review-one',
      result: 'Review passed.',
      sourceId: source.canonicalConversationId,
      subscriptionId: 'test-watch',
    };
    const invokeCli = (input: object, selection: Record<string, string> = {}) =>
      Bun.spawnSync(
        [
          process.execPath,
          'bin/cli.ts',
          'session',
          'notify',
          '--input-json',
          JSON.stringify(input),
          '--json',
        ],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: {
            DISPATCH_CONFIG_DIR: directory,
            DISPATCH_NEXT_DB: database,
            DISPATCH_NO_UPDATE_CHECK: '1',
            PATH: process.env.PATH,
            ...selection,
          },
          stderr: 'pipe',
          stdout: 'pipe',
        }
      );
    const runCli = (
      input: object,
      selection?: Record<string, string>
    ): unknown => {
      const result = invokeCli(input, selection);
      expect(result.stderr.toString()).toBe('');
      expect(result.success).toBe(true);
      return JSON.parse(result.stdout.toString()) as unknown;
    };
    try {
      const subscribed = runCli({
        action: 'subscribe',
        confirm: true,
        name: 'Review',
        sourceId: source.canonicalConversationId,
        subscriptionId: 'test-watch',
        targetId: target.conversationId,
      });
      expect(subscribed).toMatchObject({
        fireCount: 0,
        latest: null,
        state: 'active',
        subscriptionId: 'test-watch',
      });
      expect(runCli(show, { DISPATCH_HOST_NAME: host.name })).toEqual(
        subscribed
      );
      const wrongHost = invokeCli(show, {
        DISPATCH_HOST_NAME: 'other-notification-host',
      });
      expect(wrongHost.success).toBe(false);
      expect(wrongHost.stderr.toString()).toContain(
        'Subscription not found on this host'
      );
      const unknownHost = invokeCli(show, { DISPATCH_HOST_ID: 'unknown-host' });
      expect(unknownHost.success).toBe(false);
      expect(unknownHost.stderr.toString()).toContain(
        'Select a registered local Dispatch host'
      );
      writeFileSync(join(directory, 'config.json'), 'not-json');
      expect(runCli(show, { DISPATCH_HOST_NAME: host.name })).toEqual(
        subscribed
      );
      writeFileSync(join(directory, 'config.json'), '{}');
      const ambiguous = invokeCli(show);
      expect(ambiguous.success).toBe(false);
      expect(ambiguous.stderr.toString()).toContain(
        'Select a registered local Dispatch host'
      );
      writeFileSync(
        join(directory, 'config.json'),
        JSON.stringify({ hostName: 'missing-host' })
      );
      const unknownConfig = invokeCli(show);
      expect(unknownConfig.success).toBe(false);
      expect(unknownConfig.stderr.toString()).toContain(
        'Select a registered local Dispatch host'
      );
      writeFileSync(
        join(directory, 'config.json'),
        JSON.stringify({ hostName: host.name })
      );
      const server = startOperatorMcpHttpServer({
        bearerToken: TEST_BEARER_TOKEN,
        hostId: host.id,
        identity,
        port: 0,
      }).unwrap();
      closeServer = () => server.stop();
      const initialize = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'notification-test', version: '1' },
            protocolVersion: '2025-03-26',
          },
        },
        { bearerToken: TEST_BEARER_TOKEN }
      );
      expect(initialize.status).toBe(200);
      expect(initialize.body.error).toBeUndefined();
      let nextId = 2;
      const call = async (input: object): Promise<unknown> => {
        nextId += 1;
        const response = await postMcpJsonRpc(
          server.mcpUrl,
          {
            id: nextId,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: {
              arguments: input,
              name: 'dispatch_next_session_notify',
            },
          },
          {
            bearerToken: TEST_BEARER_TOKEN,
            sessionId: initialize.sessionId ?? undefined,
          }
        );
        expect(response.status).toBe(200);
        expect(response.body.error).toBeUndefined();
        const result = response.body.result as {
          isError?: boolean;
          structuredContent?: unknown;
        };
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toBeDefined();
        return result.structuredContent;
      };
      const denied = await postMcpJsonRpc(server.mcpUrl, {
        id: 2,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: complete,
          name: 'dispatch_next_session_notify',
        },
      });
      expect(denied.status).toBe(401);
      expect(await call(show)).toEqual(runCli(show));
      expect(await call(show)).toMatchObject({ fireCount: 0, state: 'active' });
      const completed = await call(complete);
      expect(completed).toMatchObject({
        fireCount: 1,
        latest: {
          correlationId: expect.any(String),
          result: 'Review passed.',
          signal: 'session.completed',
        },
        state: 'fired',
        subscriptionId: 'test-watch',
      });
      expect(await call(show)).toEqual(runCli(show));
      expect(runCli(complete)).toEqual(completed);
      expect(await call(show)).toMatchObject({ fireCount: 1, state: 'fired' });
    } finally {
      await closeServer?.();
      identity.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  test('reads indexed local history identically through CLI and operator MCP', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-history-surface-'));
    const database = join(directory, 'dispatch.sqlite');
    const identity = openIdentityStore(database).unwrap();
    let closeServer: (() => Promise<void>) | undefined;
    try {
      const host = identity.ensureHost({ name: 'history-test' }).unwrap();
      const source = registerAgent(identity, {
        hostId: host.id,
        nativeSessionId: WORKER_UUID,
        profileKey: 'default',
        provider: 'claude',
      }).unwrap();
      const claudeDirectory = join(directory, '.claude');
      const projectDirectory = join(
        claudeDirectory,
        'projects',
        '-synthetic-workspace'
      );
      const codexDirectory = join(directory, '.codex');
      mkdirSync(projectDirectory, { recursive: true });
      mkdirSync(join(codexDirectory, 'sessions'), { recursive: true });
      const answer = 'synthetic-history-complete';
      writeFileSync(
        join(projectDirectory, `${WORKER_UUID}.jsonl`),
        `${JSON.stringify({
          message: {
            content: [{ text: answer, type: 'text' }],
            role: 'assistant',
          },
          sessionId: WORKER_UUID,
          timestamp: '2026-12-31T17:00:00.000Z',
          type: 'assistant',
        })}\n`
      );
      const arbitraryFile = join(directory, 'unregistered.jsonl');
      writeFileSync(
        arbitraryFile,
        `${JSON.stringify({ content: 'unregistered-history', role: 'user' })}\n`
      );
      const runCli = (args: readonly string[]): unknown => {
        const result = Bun.spawnSync(
          [process.execPath, 'bin/cli.ts', 'history', ...args, '--json'],
          {
            cwd: fileURLToPath(new URL('..', import.meta.url)),
            env: {
              CLAUDE_CONFIG_DIR: claudeDirectory,
              CODEX_HOME: codexDirectory,
              DISPATCH_CONFIG_DIR: directory,
              DISPATCH_HOST_NAME: host.name,
              DISPATCH_NEXT_DB: database,
              DISPATCH_NO_UPDATE_CHECK: '1',
              HOME: directory,
              PATH: process.env.PATH,
            },
            stderr: 'pipe',
            stdout: 'pipe',
          }
        );
        expect(result.stderr.toString()).toBe('');
        expect(result.success).toBe(true);
        return JSON.parse(result.stdout.toString()) as unknown;
      };
      runCli(['index', '--provider', 'claude']);
      const cli = runCli([
        'query',
        '--mode',
        'search',
        '--agent-id',
        source.canonicalConversationId,
        '--text',
        answer,
      ]);
      expect(cli).toMatchObject({
        items: [{ kind: 'assistant', text: answer }],
        partial: false,
        sources: [expect.objectContaining({ provider: 'claude' })],
        stale: false,
      });
      const server = startOperatorMcpHttpServer({
        bearerToken: TEST_BEARER_TOKEN,
        hostId: host.id,
        identity,
        port: 0,
      }).unwrap();
      closeServer = () => server.stop();
      const initialize = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'history-test', version: '1' },
            protocolVersion: '2025-03-26',
          },
        },
        { bearerToken: TEST_BEARER_TOKEN }
      );
      expect(initialize.status).toBe(200);
      expect(initialize.body.error).toBeUndefined();
      const authentication = {
        bearerToken: TEST_BEARER_TOKEN,
        sessionId: initialize.sessionId ?? undefined,
      };
      const queried = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 2,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            arguments: {
              agentId: source.canonicalConversationId,
              mode: 'search',
              text: answer,
            },
            name: 'dispatch_next_history_query',
          },
        },
        authentication
      );
      expect(queried.status).toBe(200);
      expect(queried.body.error).toBeUndefined();
      const queriedResult = queried.body.result as {
        isError?: boolean;
        structuredContent?: unknown;
      };
      expect(queriedResult.isError).not.toBe(true);
      expect(queriedResult.structuredContent).toEqual(cli);
      const refused = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 3,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            arguments: { filePath: arbitraryFile, provider: 'claude' },
            name: 'dispatch_next_history_index',
          },
        },
        authentication
      );
      const refusedResult = refused.body.result as
        | { isError?: boolean }
        | undefined;
      expect(Boolean(refused.body.error || refusedResult?.isError)).toBe(true);
    } finally {
      await closeServer?.();
      identity.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  test('reports usage identically through CLI and operator MCP without changing provider files', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-usage-surface-'));
    const database = join(directory, 'dispatch.sqlite');
    let closeServer: (() => Promise<void>) | undefined;
    try {
      const codexHome = join(directory, '.codex');
      const claudeHome = join(directory, '.claude');
      const dispatchHome = join(directory, '.dispatch');
      const sessions = join(codexHome, 'sessions', '2026', '12', '31');
      mkdirSync(sessions, { recursive: true });
      mkdirSync(claudeHome, { recursive: true });
      mkdirSync(dispatchHome, { recursive: true });
      const transcript = join(
        sessions,
        `rollout-2026-12-31T12-34-00-${WORKER_UUID}.jsonl`
      );
      const observedAt = new Date(Date.now() - 20_000).toISOString();
      const resetSeconds = Math.floor(Date.now() / 1000) + 3600;
      const privateText = 'synthetic-private-conversation-content';
      const content = `${JSON.stringify({
        payload: {
          rate_limits: {
            limit_id: 'codex',
            primary: {
              resets_at: resetSeconds,
              used_percent: 35,
              window_minutes: 300,
            },
          },
          type: 'token_count',
        },
        timestamp: observedAt,
        type: 'event_msg',
      })}\n${JSON.stringify({
        payload: { message: privateText, type: 'agent_message' },
        timestamp: observedAt,
        type: 'event_msg',
      })}\n`;
      writeFileSync(transcript, content);
      const settings = join(claudeHome, 'settings.json');
      const originalSettings = '{"synthetic":"preserve"}\n';
      writeFileSync(settings, originalSettings);
      const usageState = join(claudeHome, '.claude.json');
      const accountUuid = 'fixture-account-never-output';
      const cache = JSON.stringify({
        cachedUsageUtilization: {
          accountUuid,
          fetchedAtMs: Date.parse(observedAt),
          utilization: {
            five_hour: {
              resets_at: new Date(resetSeconds * 1000).toISOString(),
              utilization: 12.5,
            },
          },
        },
        oauthAccount: { accountUuid },
        unrelated: privateText,
      });
      writeFileSync(usageState, cache);
      const originalFiles = [codexHome, claudeHome, dispatchHome].map(
        (root) => ({ files: readdirSync(root, { recursive: true }), root })
      );
      const usageEnv = {
        CLAUDE_CONFIG_DIR: claudeHome,
        CODEX_HOME: codexHome,
        DISPATCH_CONFIG_DIR: directory,
        DISPATCH_HOME: dispatchHome,
        DISPATCH_NEXT_DB: database,
        DISPATCH_NO_UPDATE_CHECK: '1',
        HOME: directory,
        PATH: '/usr/bin:/bin',
      };
      const cwd = fileURLToPath(new URL('..', import.meta.url));
      const processResult = Bun.spawnSync(
        [process.execPath, '--no-env-file', 'bin/cli.ts', 'usage', '--json'],
        {
          cwd,
          env: usageEnv,
          stderr: 'pipe',
          stdout: 'pipe',
        }
      );
      expect(processResult.stderr.toString()).toBe('');
      expect(processResult.success).toBe(true);
      const cli = JSON.parse(processResult.stdout.toString()) as unknown;
      expect(structuredClone(cli)).toMatchObject({
        partial: expect.any(Boolean),
        profiles: expect.arrayContaining([
          expect.objectContaining({
            provider: 'claude',
            source: 'claude_cache',
            windows: expect.arrayContaining([
              expect.objectContaining({
                name: 'five_hour',
                observedAt,
                remainingPercent: 87.5,
                status: 'fresh',
              }),
            ]),
          }),
          expect.objectContaining({
            profile: 'default',
            provider: 'codex',
            windows: expect.arrayContaining([
              expect.objectContaining({
                name: 'primary',
                observedAt,
                remainingPercent: 65,
                resetsAt: new Date(resetSeconds * 1000).toISOString(),
                status: 'fresh',
              }),
            ]),
          }),
        ]),
      });
      // Start the operator entry point so a missing profile handoff cannot
      // pass by injecting the reader directly into the test server.
      const server = Bun.spawn(
        [process.execPath, '--no-env-file', 'bin/server.ts', 'mcp-http'],
        {
          cwd,
          env: {
            ...usageEnv,
            DISPATCH_MCP_BEARER_TOKEN: TEST_BEARER_TOKEN,
            DISPATCH_MCP_BIND: '127.0.0.1',
            DISPATCH_MCP_PORT: '0',
          },
          stderr: 'inherit',
          stdin: 'ignore',
          stdout: 'pipe',
          timeout: 15_000,
        }
      );
      closeServer = async () => {
        server.kill('SIGTERM');
        await server.exited;
      };
      const { value } = await server.stdout.getReader().read();
      const mcpUrl =
        new TextDecoder().decode(value).trim().split(' ').at(-1) ?? '';
      expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const initialized = await postMcpJsonRpc(
        mcpUrl,
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'usage-test', version: '1' },
            protocolVersion: '2025-03-26',
          },
        },
        { bearerToken: TEST_BEARER_TOKEN }
      );
      expect(initialized.status).toBe(200);
      expect(initialized.body.error).toBeUndefined();
      const response = await postMcpJsonRpc(
        mcpUrl,
        {
          id: 2,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { arguments: {}, name: 'dispatch_next_system_usage' },
        },
        {
          bearerToken: TEST_BEARER_TOKEN,
          sessionId: initialized.sessionId ?? undefined,
        }
      );
      expect(response.status).toBe(200);
      expect(response.body.error).toBeUndefined();
      const result = response.body.result as {
        isError?: boolean;
        structuredContent?: unknown;
      };
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(cli);
      for (const serialized of [JSON.stringify(cli), JSON.stringify(result)]) {
        expect(serialized).not.toContain(directory);
        expect(serialized).not.toContain(privateText);
        expect(serialized).not.toContain(accountUuid);
        expect(serialized).not.toContain(WORKER_UUID);
      }
      expect(readFileSync(transcript, 'utf-8')).toBe(content);
      expect(readFileSync(settings, 'utf-8')).toBe(originalSettings);
      expect(readFileSync(usageState, 'utf-8')).toBe(cache);
      for (const { files, root } of originalFiles) {
        expect(readdirSync(root, { recursive: true })).toEqual(files);
      }
    } finally {
      await closeServer?.();
      rmSync(directory, { force: true, recursive: true });
    }
  }, 20_000);

  test('refuses plaintext bearer bind on non-loopback host without TLS or explicit override', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const denied = startOperatorMcpHttpServer({
        bearerToken: TEST_BEARER_TOKEN,
        hostname: '100.64.0.12',
        identity,
        port: 0,
      });
      expect(denied.isErr()).toBe(true);
      if (denied.isErr()) {
        expect(denied.error.message).toContain('plaintext');
      }
    } finally {
      identity.close();
    }
  });

  test('keeps HTTP streaming connection alive beyond Bun 10s default idle timeout for long event.wait', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const host = identity.ensureHost({ name: 'long-wait-st' }).unwrap();
    const worker = registerAgent(identity, {
      hostId: host.id,
      nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad799',
      profileKey: 'default',
      provider: 'codex',
    }).unwrap();
    const server = startOperatorMcpHttpServer({
      bearerToken: TEST_BEARER_TOKEN,
      identity,
      port: 0,
    }).unwrap();
    try {
      const init = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'codex-long-wait', version: '1.0.0' },
            protocolVersion: '2025-03-26',
          },
        },
        { bearerToken: TEST_BEARER_TOKEN }
      );
      expect(init.status).toBe(200);
      const waitToolName = deriveMcpToolName('dispatch-next', 'event.wait');
      const longWait = await postMcpJsonRpc(
        server.mcpUrl,
        {
          id: 2,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            arguments: {
              agentId: worker.canonicalConversationId,
              pollIntervalMs: 500,
              timeoutMs: 11_500,
              until: ['done'],
            },
            name: waitToolName,
          },
        },
        {
          bearerToken: TEST_BEARER_TOKEN,
          sessionId: init.sessionId ?? undefined,
        }
      );
      expect(longWait.status).toBe(200);
      const payload = JSON.stringify(longWait.body.result);
      expect(payload).toContain('"timedOut":true');
      expect(payload).toContain('"matched":false');
    } finally {
      await server.stop();
      identity.close();
    }
  }, 20_000);
});
