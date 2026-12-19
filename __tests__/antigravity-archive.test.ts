import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAntigravityArchiveAdapter } from '../src/providers/antigravity-archive.js';
import { discoverAntigravityEndpoint } from '../src/providers/antigravity-endpoint.js';
import { createDefaultProviderArchiveRegistry } from '../src/providers/archive.js';
import type { ProviderArchiveRequest } from '../src/providers/archive.js';

const PROFILE = 'work';
const SESSION = 'conv-1';
const TOKEN = 'synthetic-csrf-token-7f3a';
const temporaryDirectories: string[] = [];
const servers: { stop: (force?: boolean) => void }[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-agy-archive-'));
  temporaryDirectories.push(directory);
  return directory;
};

const writeHub = (
  root: string,
  profile: string,
  hub: { csrfToken: string; httpPort: number; pid: number }
): void => {
  const directory = join(root, profile, 'daemon');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `hub_${hub.pid}.json`), JSON.stringify(hub));
};

const request = (
  overrides: Partial<ProviderArchiveRequest> = {}
): ProviderArchiveRequest => ({
  action: 'archive',
  conversationId: 'cv_00000000000000000000000001',
  force: false,
  hostId: 'ho_00000000000000000000000001',
  localHost: true,
  nativeKeys: [{ nativeConversationId: SESSION, profileKey: PROFILE }],
  provider: 'antigravity',
  ...overrides,
});

type Received = Readonly<{
  body: unknown;
  headers: Record<string, string | null>;
  path: string;
}>;

/** A local Connect server standing in for one profile's language server. */
const connectServer = (
  respond: (path: string, body: unknown) => Response = () => Response.json({})
) => {
  const received: Received[] = [];
  const server = Bun.serve({
    fetch: async (incoming) => {
      const body: unknown = await incoming.json();
      const path = new URL(incoming.url).pathname;
      received.push({
        body,
        headers: {
          'connect-protocol-version': incoming.headers.get(
            'connect-protocol-version'
          ),
          'content-type': incoming.headers.get('content-type'),
          'x-antigravity-csrf-token': incoming.headers.get(
            'x-antigravity-csrf-token'
          ),
        },
        path,
      });
      return respond(path, body);
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  servers.push(server);
  return { port: server.port ?? 0, received };
};

const adapterFor = (port: number) => {
  const root = temporaryDirectory();
  writeHub(root, PROFILE, { csrfToken: TOKEN, httpPort: port, pid: 4242 });
  return createAntigravityArchiveAdapter({
    dataRoot: root,
    env: {},
    isAlive: (pid) => pid === 4242,
  });
};

describe('Antigravity endpoint discovery', () => {
  test('uses the environment when its app-data directory names the profile', () => {
    expect(
      discoverAntigravityEndpoint(PROFILE, {
        dataRoot: temporaryDirectory(),
        env: {
          ANTIGRAVITY_APP_DATA_DIR: `/home/someone/.gemini/${PROFILE}`,
          ANTIGRAVITY_CSRF_TOKEN: TOKEN,
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5123',
        },
      })
    ).toEqual({ baseUrl: 'http://127.0.0.1:5123', csrfToken: TOKEN });
  });

  test('ignores the environment for another profile', () => {
    expect(
      discoverAntigravityEndpoint(PROFILE, {
        dataRoot: temporaryDirectory(),
        env: {
          ANTIGRAVITY_APP_DATA_DIR: '/home/someone/.gemini/personal',
          ANTIGRAVITY_CSRF_TOKEN: TOKEN,
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5123',
        },
      })
    ).toBeNull();
  });

  test('refuses an environment address off the loopback interface', () => {
    expect(
      discoverAntigravityEndpoint(PROFILE, {
        dataRoot: temporaryDirectory(),
        env: {
          ANTIGRAVITY_APP_DATA_DIR: PROFILE,
          ANTIGRAVITY_CSRF_TOKEN: TOKEN,
          ANTIGRAVITY_LS_ADDRESS: 'http://192.0.2.10:5123',
        },
      })
    ).toBeNull();
  });

  test('reads a live hub daemon discovery file', () => {
    const root = temporaryDirectory();
    writeHub(root, PROFILE, { csrfToken: TOKEN, httpPort: 6001, pid: 77 });
    expect(
      discoverAntigravityEndpoint(PROFILE, {
        dataRoot: root,
        env: {},
        isAlive: (pid) => pid === 77,
      })
    ).toEqual({ baseUrl: 'http://127.0.0.1:6001', csrfToken: TOKEN });
  });

  test('ignores a hub file whose process is gone', () => {
    const root = temporaryDirectory();
    writeHub(root, PROFILE, { csrfToken: TOKEN, httpPort: 6001, pid: 77 });
    expect(
      discoverAntigravityEndpoint(PROFILE, {
        dataRoot: root,
        env: {},
        isAlive: () => false,
      })
    ).toBeNull();
  });

  test('reads a hub file named for its port by the pid inside it', () => {
    const root = temporaryDirectory();
    const directory = join(root, PROFILE, 'daemon');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'hub_6001.json'),
      JSON.stringify({ csrfToken: TOKEN, httpPort: 6001, pid: 78 })
    );
    const alive: number[] = [];
    expect(
      discoverAntigravityEndpoint(PROFILE, {
        dataRoot: root,
        env: {},
        isAlive: (pid) => {
          alive.push(pid);
          return true;
        },
      })
    ).toEqual({ baseUrl: 'http://127.0.0.1:6001', csrfToken: TOKEN });
    expect(alive).toEqual([78]);
  });
});

describe('Antigravity archive adapter', () => {
  test('archives through UpdateConversation after checking the run state', async () => {
    const server = connectServer();
    const outcome = await adapterFor(server.port).sync(request());
    expect(outcome).toEqual({ status: 'synced' });
    expect(server.received.map((call) => call.path)).toEqual([
      '/product.v1.ConversationService/GetConversation',
      '/product.v1.ConversationService/UpdateConversation',
    ]);
    expect(server.received[1]).toEqual({
      body: { annotations: { archived: true }, conversationId: SESSION },
      headers: {
        'connect-protocol-version': '1',
        'content-type': 'application/json',
        'x-antigravity-csrf-token': TOKEN,
      },
      path: '/product.v1.ConversationService/UpdateConversation',
    });
  });

  test('unarchives with archived false and no run-state check', async () => {
    const server = connectServer();
    const outcome = await adapterFor(server.port).sync(
      request({ action: 'unarchive' })
    );
    expect(outcome).toEqual({ status: 'synced' });
    expect(server.received).toHaveLength(1);
    expect(server.received[0]?.body).toEqual({
      annotations: { archived: false },
      conversationId: SESSION,
    });
  });

  test('leaves a running conversation alone unless forced', async () => {
    const server = connectServer((path) =>
      path.endsWith('/GetConversation')
        ? Response.json({ state: { runState: 'RUN_STATE_RUNNING' } })
        : Response.json({})
    );
    const adapter = adapterFor(server.port);
    expect(await adapter.sync(request())).toEqual({
      error: `Antigravity conversation ${SESSION} is running; retry once its turn ends`,
      status: 'failed',
    });
    expect(server.received).toHaveLength(1);
    expect(await adapter.sync(request({ force: true }))).toEqual({
      status: 'synced',
    });
    expect(server.received.at(-1)?.path).toEndWith('/UpdateConversation');
  });

  test('does not archive when the run state cannot be read', async () => {
    const server = connectServer((path) =>
      path.endsWith('/GetConversation')
        ? new Response('{"state": {"runSt', {
            headers: { 'content-type': 'application/json' },
          })
        : Response.json({})
    );
    expect(await adapterFor(server.port).sync(request())).toEqual({
      error: 'Antigravity GetConversation failed: unreadable_response',
      status: 'failed',
    });
    expect(server.received).toHaveLength(1);
  });

  test('is pending when no language server runs for the profile', async () => {
    const adapter = createAntigravityArchiveAdapter({
      dataRoot: temporaryDirectory(),
      env: {},
    });
    expect(await adapter.sync(request())).toEqual({
      reason: `Antigravity language server for profile ${PROFILE} is not running; retry once it is (antigravity_ls_unavailable)`,
      status: 'pending',
    });
  });

  test('is pending when the discovered server does not answer', async () => {
    const server = connectServer();
    const adapter = adapterFor(server.port);
    for (const running of servers.splice(0)) {
      running.stop(true);
    }
    expect(await adapter.sync(request())).toMatchObject({ status: 'pending' });
  });

  test('reports a Connect error code without the server message or token', async () => {
    const server = connectServer((path) =>
      path.endsWith('/UpdateConversation')
        ? Response.json(
            { code: 'permission_denied', message: `bad token ${TOKEN}` },
            { status: 403 }
          )
        : Response.json({})
    );
    const outcome = await adapterFor(server.port).sync(request());
    expect(outcome).toEqual({
      error: 'Antigravity UpdateConversation failed: permission_denied',
      status: 'failed',
    });
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  test('reports an unknown conversation', async () => {
    const server = connectServer(() =>
      Response.json({ code: 'not_found', message: 'nope' }, { status: 404 })
    );
    expect(await adapterFor(server.port).sync(request())).toEqual({
      error: `Antigravity has no conversation ${SESSION}`,
      status: 'failed',
    });
  });

  test('refuses remote hosts and path-like profiles before any call', async () => {
    const server = connectServer();
    const adapter = adapterFor(server.port);
    expect(await adapter.sync(request({ localHost: false }))).toMatchObject({
      status: 'unsupported',
    });
    expect(await adapter.sync(request({ localHost: null }))).toMatchObject({
      status: 'pending',
    });
    expect(
      await adapter.sync(
        request({
          nativeKeys: [{ nativeConversationId: SESSION, profileKey: '../x' }],
        })
      )
    ).toMatchObject({ status: 'unsupported' });
    expect(await adapter.sync(request({ nativeKeys: [] }))).toMatchObject({
      status: 'unsupported',
    });
    expect(server.received).toHaveLength(0);
  });

  test('is registered in the default registry', () => {
    expect(createDefaultProviderArchiveRegistry().has('antigravity')).toBe(
      true
    );
  });
});
