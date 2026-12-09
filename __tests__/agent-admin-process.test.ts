import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveToolName } from '@ontrails/mcp';
import { z } from 'zod';

import { createAdminStore } from '../src/admin/store.js';
import { app } from '../src/app.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { ObservationStore } from '../src/store/observations/store.js';
import { stationEnsure } from '../src/trails/station-admin.js';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const directories: string[] = [];
const nativeSessionId = '018f1f04-95d1-7b31-b90f-fdfb913ad650';

const stationOutput = z.object({
  createdAt: z.string(),
  id: z.string(),
  name: z.string(),
});

const registrationOutput = z.object({
  authority: z.literal('observe'),
  canonicalConversationId: z.string(),
  created: z.boolean(),
  nativeSessionId: z.string(),
  profileKey: z.string(),
  provider: z.literal('codex'),
  stationId: z.string(),
});

const authorizationOutput = z.object({
  authorizedAt: z.string(),
  binding: z.object({
    authority: z.literal('manage'),
    conversationId: z.string(),
    generation: z.number(),
    processPid: z.number().nullable(),
    rexBlockId: z.string().nullable(),
  }),
  currentAssociationProvesLiveness: z.literal(false),
  nativeIdentityEvidence: z.literal('operator-attestation'),
  operatorReference: z.string(),
  processLivenessVerified: z.literal(false),
  rexAssociationVerified: z.literal(false),
});

const jsonRpcResponse = z.object({
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  id: z.number().optional(),
  result: z.unknown().optional(),
});

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-admin-process-'));
  directories.push(directory);
  return join(directory, 'dispatch.sqlite');
};

const runCli = (
  databasePath: string,
  args: readonly string[]
): { stderr: string; stdout: string; success: boolean } => {
  const result = Bun.spawnSync(['bun', 'bin/cli.ts', ...args], {
    cwd: appRoot,
    env: { ...process.env, DISPATCH_NEXT_DB: databasePath },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  return {
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
    success: result.success,
  };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('agent admin real processes', () => {
  test('registers observe-only, explicitly authorizes, and persists evidence', () => {
    const databasePath = temporaryDatabase();
    const stationProcess = runCli(databasePath, ['station', 'ensure']);
    expect(stationProcess.success).toBe(true);
    expect(stationProcess.stderr).toBe('');
    const station = stationOutput.parse(JSON.parse(stationProcess.stdout));
    expect(station.name).toBe('local');

    const repeatedStation = runCli(databasePath, ['station', 'ensure']);
    expect(repeatedStation.success).toBe(true);
    expect(stationOutput.parse(JSON.parse(repeatedStation.stdout))).toEqual(
      station
    );

    const registeredProcess = runCli(databasePath, [
      'agent',
      'register',
      '--alias',
      'reviewer',
      '--native-session-id',
      nativeSessionId,
      '--profile-key',
      'default',
      '--provider',
      'codex',
      '--station-id',
      station.id,
    ]);
    expect(registeredProcess.success).toBe(true);
    expect(registeredProcess.stderr).toBe('');
    const registered = registrationOutput.parse(
      JSON.parse(registeredProcess.stdout)
    );
    expect(registered.authority).toBe('observe');

    const authorizedProcess = runCli(databasePath, [
      'agent',
      'authorize',
      '--canonical-conversation-id',
      registered.canonicalConversationId,
      '--confirm',
      '--expected-generation',
      '0',
      '--native-session-id',
      nativeSessionId,
      '--operator-reference',
      'terminal:operator-approval-1',
      '--profile-key',
      'default',
      '--provider',
      'codex',
      '--station-id',
      station.id,
    ]);
    expect(authorizedProcess.success).toBe(true);
    expect(authorizedProcess.stderr).toBe('');
    const authorized = authorizationOutput.parse(
      JSON.parse(authorizedProcess.stdout)
    );
    expect(authorized.binding.conversationId).toBe(
      registered.canonicalConversationId
    );
    expect(authorized.binding.processPid).toBe(null);
    expect(authorized.binding.rexBlockId).toBe(null);

    const reopenedIdentity = openIdentityStore(databasePath).unwrap();
    expect(reopenedIdentity.health().unwrap()).toEqual({ status: 'healthy' });
    const observations = new ObservationStore(reopenedIdentity);
    expect(observations.listProjections().unwrap()).toEqual([]);
    const reopenedAdmin = createAdminStore(reopenedIdentity).unwrap();
    expect(
      reopenedAdmin
        .getAuthorizationEvidence(
          registered.canonicalConversationId,
          authorized.binding.generation
        )
        .unwrap()
    ).toMatchObject(authorized);
    expect(
      reopenedIdentity
        .databaseConnection()
        .query<{ version: number }, []>(
          'SELECT version FROM schema_migrations ORDER BY version'
        )
        .all()
        .map((row) => row.version)
    ).toEqual([1, 2, 4, 5, 7, 8]);
    expect(statSync(databasePath).mode % 0o1000).toBe(0o600);
    reopenedIdentity.close();
  });

  test('does not list or execute the hidden admin tool through real MCP', async () => {
    const process = Bun.spawn(['bun', 'bin/mcp.ts'], {
      cwd: appRoot,
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    });
    const hiddenToolName = deriveToolName(app.name, stationEnsure.id);
    const requests = [
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'dispatch-admin-test', version: '0.1.0' },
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
        params: { arguments: {}, name: hiddenToolName },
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
    const responses = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => jsonRpcResponse.parse(JSON.parse(line)));

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(responses.find((response) => response.id === 2)?.result).toEqual({
      tools: [
        expect.objectContaining({ name: 'dispatch_next_system_status' }),
        expect.objectContaining({ name: 'dispatch_next_agent_list' }),
        expect.objectContaining({ name: 'dispatch_next_agent_show' }),
        expect.objectContaining({ name: 'dispatch_next_event_list' }),
      ],
    });
    const hiddenCall = responses.find((response) => response.id === 3);
    expect(hiddenCall?.error).toBeUndefined();
    expect(hiddenCall?.result).toMatchObject({
      content: [
        { text: expect.stringContaining(hiddenToolName), type: 'text' },
      ],
      isError: true,
    });
  });
});
