import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NotFoundError, run, ValidationError } from '@ontrails/core';
import { deriveMcpTools } from '@ontrails/mcp';

import { app } from '../src/app.js';
import { mcpTrailAllowlist } from '../src/mcp-boundary.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { operatorPermit } from './operator-permit-fixture.js';

const directories: string[] = [];
const envelope = (provider: string) => ({
  captured_at: '2026-10-26T20:00:00.000Z',
  hook_event_name: 'SessionStart',
  schema_version: 1,
  session_id:
    provider === 'claude'
      ? '11111111-1111-4111-8111-111111111111'
      : '22222222-2222-4222-8222-222222222222',
  source: provider,
});
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('observation import surface', () => {
  test('accepts private absolute paths with spaces and long nested paths', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch path '));
    directories.push(directory);
    const nested = join(directory, 'a'.repeat(180), 'b'.repeat(180));
    mkdirSync(nested, { recursive: true });
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const options = {
        ctx: { permit: operatorPermit },
        resources: { 'store.identity': identity },
      };
      for (const parent of [directory, nested]) {
        const path = join(parent, 'capture file.jsonl');
        writeFileSync(path, `${JSON.stringify(envelope('claude'))}\n`, {
          mode: 0o600,
        });
        const result = await run(
          app,
          'observation.import',
          { path, provider: 'claude' },
          options
        );
        expect(result.isOk()).toBe(true);
        if (result.isOk()) {
          expect(result.value).toMatchObject({ observations: 1 });
        }
        const replay = await run(
          app,
          'observation.import',
          { path, provider: 'claude' },
          options
        );
        expect(replay.isOk()).toBe(true);
        if (replay.isOk()) {
          expect(replay.value).toMatchObject({ observations: 0 });
        }
      }
    } finally {
      identity.close();
    }
  });

  test('imports a private mixed feed through scoped passes and resumes without duplicates', async () => {
    const directory = mkdtempSync(
      join(tmpdir(), 'dispatch-observation-surface-')
    );
    directories.push(directory);
    const path = join(directory, 'capture.jsonl');

    writeFileSync(
      path,
      `\n${JSON.stringify(envelope('claude'))}\n\n${JSON.stringify(envelope('codex'))}\n`,
      { mode: 0o600 }
    );
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      for (const provider of ['claude', 'codex']) {
        const result = await run(
          app,
          'observation.import',
          { path, provider },
          {
            ctx: { permit: operatorPermit },
            resources: { 'store.identity': identity },
          }
        );
        expect(result.isOk()).toBe(true);
        if (result.isOk()) {
          expect(result.value).toMatchObject({
            gaps: 0,
            observations: 1,
            skipped: 1,
          });
        }
      }
      const replay = await run(
        app,
        'observation.import',
        { path, provider: 'claude' },
        {
          ctx: { permit: operatorPermit },
          resources: { 'store.identity': identity },
        }
      );
      expect(replay.isOk()).toBe(true);
      if (replay.isOk()) {
        expect(replay.value).toMatchObject({ gaps: 0, observations: 0 });
      }
      expect(identity.listConversations().unwrap()).toHaveLength(2);
    } finally {
      identity.close();
    }
  });

  test('rejects relative paths before creating a host and reports missing files precisely', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const options = {
        ctx: { permit: operatorPermit },
        resources: { 'store.identity': identity },
      };
      const relative = await run(
        app,
        'observation.import',
        { path: 'relative.jsonl', provider: 'claude' },
        options
      );
      expect(relative.isErr()).toBe(true);
      if (relative.isErr()) {
        expect(relative.error).toBeInstanceOf(ValidationError);
      }
      expect(
        identity
          .databaseConnection()
          .query<{ count: number }, []>('SELECT count(*) AS count FROM hosts')
          .get()?.count
      ).toBe(0);
      const missing = await run(
        app,
        'observation.import',
        {
          path: '/nonexistent-dispatch-next-capture.jsonl',
          provider: 'claude',
        },
        options
      );
      expect(missing.isErr()).toBe(true);
      if (missing.isErr()) {
        expect(missing.error).toBeInstanceOf(NotFoundError);
      }
    } finally {
      identity.close();
    }
  });

  test('keeps import writes outside the MCP boundary', () => {
    const tools = deriveMcpTools(app, { include: mcpTrailAllowlist });
    expect(tools.isOk()).toBe(true);
    if (tools.isOk()) {
      expect(tools.value.map((tool) => tool.trailId)).toEqual([
        'system.status',
        'agent.list',
        'agent.show',
        'event.list',
      ]);
    }
  });
});
