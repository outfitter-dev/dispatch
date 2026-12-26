import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTrailContext, Result, run } from '@ontrails/core';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import { app } from '../src/app.js';
import { listOutdatedSessions } from '../src/inspection/cli-versions.js';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityDatabase } from '../src/store/identity/database.js';
import { LAUNCHED_CLI_VERSION_MIGRATION_VERSION } from '../src/store/identity/launched-cli-version-migration.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { cliVersionsResource } from '../src/versions/inventory.js';
import type { CliVersions } from '../src/versions/inventory.js';
import { localOperatorPermit } from '../src/permits.js';

const setup = () => {
  const identity = openIdentityStore(':memory:').unwrap();
  const host = identity.ensureHost({ name: 'local' }).unwrap();
  const agent = registerAgent(identity, {
    hostId: host.id,
    nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad650',
    profileKey: 'default',
    provider: 'codex',
  }).unwrap();
  const authorize = (
    expectedGeneration: number,
    more: Readonly<{
      launchedCliVersion?: string;
      processPid?: number;
      rexBlockId?: string;
    }>
  ) =>
    authorizeAgent(identity, {
      ...agent,
      confirm: true,
      expectedGeneration,
      operatorReference: `test:${expectedGeneration}`,
      ...more,
    }).unwrap().binding;
  return { agent, authorize, host, identity };
};

const installedCodex = (version: string): CliVersions => ({
  installed: (cli) =>
    Promise.resolve({
      cli,
      path: `/bin/${cli}`,
      provenance: 'system',
      version,
    }),
  report: () =>
    Promise.resolve([
      {
        cli: 'codex',
        installedVersion: version,
        latestCheckedAt: null,
        latestVersion: null,
        path: '/bin/codex',
        provenance: 'system',
        updateAvailable: null,
      },
    ]),
});

describe('launch-time CLI version (DIS-172)', () => {
  test('stays with one process and is dropped for another', () => {
    const { authorize, identity } = setup();
    try {
      expect(
        authorize(0, { launchedCliVersion: '0.170.0', processPid: 41 })
          .launchedCliVersion
      ).toBe('0.170.0');
      expect(authorize(1, { processPid: 42 })).toMatchObject({
        generation: 2,
        launchedCliVersion: null,
      });
    } finally {
      identity.close();
    }
  });

  test('is dropped when an agent moves to another pane without a PID', () => {
    const { authorize, identity } = setup();
    try {
      authorize(0, { launchedCliVersion: '0.170.0', processPid: 41 });
      expect(
        authorize(1, { rexBlockId: 'block:other' }).launchedCliVersion
      ).toBeNull();
    } finally {
      identity.close();
    }
  });

  test('flags a lagging session in versions and agent.show, until it ends', async () => {
    const { agent, authorize, host, identity } = setup();
    try {
      authorize(0, { launchedCliVersion: '0.170.0', processPid: 41 });
      const options = {
        ctx: createTrailContext({
          env: {},
          permit: localOperatorPermit('test'),
        }),
        resources: {
          [cliVersionsResource.id]: installedCodex('0.180.0'),
          [identityStoreResource.id]: identity,
        },
      };
      const id = agent.canonicalConversationId;
      const versions = await run(app, 'system.versions', {}, options);
      expect(versions.unwrap()).toMatchObject({
        outdatedSessions: [
          {
            agentId: id,
            cli: 'codex',
            installedVersion: '0.180.0',
            launchedVersion: '0.170.0',
          },
        ],
        outdatedSessionsTruncated: false,
      });
      const shown = await run(app, 'agent.show', { id }, options);
      expect(shown).toEqual(
        Result.ok(
          expect.objectContaining({
            cliVersion: {
              installedVersion: '0.180.0',
              launchedVersion: '0.170.0',
              outdated: true,
            },
          })
        )
      );

      const database = identity.databaseConnection();
      const installed = new Map([['codex' as const, '0.180.0']]);
      const outdated = (env: Record<string, string> = {}) =>
        listOutdatedSessions(database, env, installed).sessions.length;
      expect(outdated()).toBe(1);
      const other = identity.ensureHost({ name: 'other' }).unwrap();
      expect(outdated({ DISPATCH_HOST_ID: other.id })).toBe(0);
      // With two hosts, the name saved by the server tells them apart.
      const config = mkdtempSync(join(tmpdir(), 'dispatch-cli-config-'));
      writeFileSync(
        join(config, 'config.json'),
        JSON.stringify({ hostName: 'local' }),
        { mode: 0o600 }
      );
      expect(outdated({ DISPATCH_CONFIG_DIR: config })).toBe(1);
      rmSync(config, { recursive: true });
      const local = { DISPATCH_HOST_ID: host.id };
      expect(outdated(local)).toBe(1);
      database.run("UPDATE runtime_bindings SET ended_at = '2026-12-26'");
      expect(outdated(local)).toBe(0);
    } finally {
      identity.close();
    }
  });

  test('adds the column to an existing database and keeps its bindings', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-cli-version-'));
    const path = join(directory, 'identity.db');
    try {
      const old = openIdentityStore(path).unwrap();
      const host = old.ensureHost({ name: 'local' }).unwrap();
      const agent = registerAgent(old, {
        hostId: host.id,
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad650',
        profileKey: 'default',
        provider: 'codex',
      }).unwrap();
      authorizeAgent(old, {
        ...agent,
        confirm: true,
        expectedGeneration: 0,
        operatorReference: 'test:old',
      }).unwrap();
      const database = old.databaseConnection();
      database.run(
        'ALTER TABLE runtime_bindings DROP COLUMN launched_cli_version'
      );
      database.run('DELETE FROM schema_migrations WHERE version = ?', [
        LAUNCHED_CLI_VERSION_MIGRATION_VERSION,
      ]);
      old.close();
      openIdentityDatabase(path).unwrap().close();
      const reopened = openIdentityStore(path).unwrap();
      expect(
        reopened.currentBinding(agent.canonicalConversationId).unwrap()
      ).toMatchObject({ generation: 1, launchedCliVersion: null });
      reopened.close();
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});
