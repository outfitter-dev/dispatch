import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isPidAlive,
  readDispatchConfig,
  readServerState,
  resolveServerLogPath,
  writeDispatchConfig,
  writeServerState,
} from '../src/cli/config.js';
import { getServerStatus, stopRunningServer } from '../src/cli/server.js';
import { startOperatorMcpHttpServer } from '../src/http/operator-mcp.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliBin = join(repoRoot, 'bin', 'cli.ts');
const hostId = 'ho_0123456789abcdefghjkmnpqrs';
const BEARER_TOKEN = 'dispatch-lifecycle-token-0123456789abcdef';
// These tests start several processes and wait for real probe timeouts.
const PROCESS_TEST_TIMEOUT_MS = 30_000;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-server-lifecycle-'));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  const env = {
    DISPATCH_CONFIG_DIR: join(dir, 'config'),
    DISPATCH_NEXT_DB: join(dir, 'dispatch.sqlite'),
    DISPATCH_STATE_DIR: join(dir, 'state'),
    XDG_STATE_HOME: join(dir, 'xdg-state'),
  };
  return { dir, env };
};

const runCli = async (args: readonly string[], env: Record<string, string>) => {
  const proc = Bun.spawn([process.execPath, cliBin, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stderr, stdout };
};

/** A separate process that answers `/health` the way a Dispatch server does. */
const startStub = async (options: {
  delayMs?: number;
  dir: string;
  instanceId: string;
  tls?: { cert: string; key: string };
}) => {
  const script = join(options.dir, 'stub.ts');
  writeFileSync(
    script,
    `const options = JSON.parse(process.argv[2] ?? '{}');
const server = Bun.serve({
  fetch: async () => {
    await Bun.sleep(options.delayMs ?? 0);
    return Response.json({ instanceId: options.instanceId, ok: true, pid: process.pid });
  },
  hostname: '127.0.0.1',
  port: 0,
  ...(options.tls === undefined ? {} : { tls: options.tls }),
});
process.stdout.write(server.port + '\\n');
`,
    'utf-8'
  );
  const { dir: _dir, ...settings } = options;
  const proc = Bun.spawn([process.execPath, script, JSON.stringify(settings)], {
    stderr: 'inherit',
    stdout: 'pipe',
  });
  cleanups.push(async () => {
    proc.kill();
    await proc.exited;
  });
  const { value } = await proc.stdout.getReader().read();
  return { pid: proc.pid, port: Number(new TextDecoder().decode(value)) };
};

const recordServer = (
  env: NodeJS.ProcessEnv,
  server: { pid: number; port: number },
  scheme = 'http'
) => {
  writeServerState(
    {
      hostId,
      hostName: 'local',
      instanceId: 'recorded-instance',
      mcpUrl: `${scheme}://127.0.0.1:${server.port}/mcp`,
      pid: server.pid,
      startedAt: new Date().toISOString(),
    },
    env
  );
};

/** A port that was free a moment ago. */
const freePort = async (): Promise<string> => {
  const probe = Bun.serve({
    fetch: () => new Response(),
    hostname: '127.0.0.1',
    port: 0,
  });
  const port = String(probe.port);
  await probe.stop(true);
  return port;
};

const openssl = (...args: string[]) => {
  const result = Bun.spawnSync(['openssl', ...args], { stderr: 'pipe' });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
};

/** A server certificate for a public name, issued by a private authority. */
const issuePrivateCertificate = (dir: string) => {
  const file = (name: string) => join(dir, name);
  const newKey = ['-newkey', 'rsa:2048', '-nodes'];
  openssl(
    'req',
    '-x509',
    ...newKey,
    '-days',
    '2',
    '-subj',
    '/CN=Private CA',
    '-keyout',
    file('ca.key'),
    '-out',
    file('ca.pem')
  );
  openssl(
    'req',
    ...newKey,
    '-subj',
    '/CN=dispatch.example.test',
    '-keyout',
    file('leaf.key'),
    '-out',
    file('leaf.csr')
  );
  openssl(
    'x509',
    '-req',
    '-days',
    '2',
    '-in',
    file('leaf.csr'),
    '-CA',
    file('ca.pem'),
    '-CAkey',
    file('ca.key'),
    '-CAcreateserial',
    '-out',
    file('leaf.pem')
  );
  return {
    cert: readFileSync(file('leaf.pem'), 'utf-8'),
    key: readFileSync(file('leaf.key'), 'utf-8'),
  };
};

describe('Dispatch server lifecycle', () => {
  test(
    'a server that is too busy to answer is reported as unknown and stays recorded',
    async () => {
      const { dir, env } = setup();
      const stub = await startStub({
        delayMs: 5000,
        dir,
        instanceId: 'recorded-instance',
      });
      recordServer(env, stub);

      const status = await getServerStatus(env);
      expect(status.state).toBe('unknown');
      expect(status.pid).toBe(stub.pid);
      expect(status.running).toBeUndefined();

      const stop = await runCli(['server', 'stop'], env);
      expect(stop.exitCode).toBe(1);
      expect(stop.stderr).toContain(`pid=${stub.pid}`);
      expect(stop.stdout).not.toContain('not running');
      expect(isPidAlive(stub.pid)).toBe(true);
      expect(readServerState(env)?.pid).toBe(stub.pid);

      const start = await runCli(['server', 'start', '--daemon'], env);
      expect(start.exitCode).toBe(1);
      expect(start.stderr).toContain(`pid=${stub.pid}`);
      expect(readServerState(env)?.pid).toBe(stub.pid);
    },
    PROCESS_TEST_TIMEOUT_MS
  );

  test('a record whose address answers as another server is dropped without a signal', async () => {
    const { dir, env } = setup();
    const stub = await startStub({ dir, instanceId: 'another-instance' });
    recordServer(env, stub);

    expect(await getServerStatus(env)).toMatchObject({
      running: false,
      state: 'stopped',
    });
    expect(await stopRunningServer(env)).toMatchObject({
      alreadyStopped: true,
      stopped: false,
    });
    expect(isPidAlive(stub.pid)).toBe(true);
    expect(readServerState(env)).toBeNull();
  });

  test.skipIf(Bun.which('openssl') === null)(
    'a TLS answer whose certificate cannot be verified leaves the state unknown',
    async () => {
      const { dir, env } = setup();
      const stub = await startStub({
        dir,
        instanceId: 'recorded-instance',
        tls: issuePrivateCertificate(dir),
      });
      recordServer(env, stub, 'https');
      expect(await getServerStatus(env)).toMatchObject({ state: 'unknown' });
      expect(await stopRunningServer(env)).toMatchObject({
        stopped: false,
        unknown: true,
      });
      expect(isPidAlive(stub.pid)).toBe(true);
      expect(readServerState(env)?.pid).toBe(stub.pid);
    },
    PROCESS_TEST_TIMEOUT_MS
  );

  test.skipIf(Bun.which('openssl') === null)(
    'stopping a TLS server also closes its loopback health address',
    async () => {
      const { dir } = setup();
      const identity = openIdentityStore(':memory:').unwrap();
      cleanups.push(() => {
        identity.close();
      });
      const server = startOperatorMcpHttpServer({
        bearerToken: BEARER_TOKEN,
        identity,
        instanceId: 'stopped-instance',
        port: 0,
        tls: issuePrivateCertificate(dir),
      }).unwrap();
      const health = server.localHealthUrl ?? '';
      try {
        const answer = await fetch(health);
        expect(answer.status).toBe(200);
      } finally {
        await server.stop();
      }
      const port = Number(new URL(health).port);
      // The port can be bound again only when the listener is gone.
      const next = Bun.serve({
        fetch: () => new Response(),
        hostname: '127.0.0.1',
        port,
      });
      expect(next.port).toBe(port);
      await next.stop(true);
    },
    PROCESS_TEST_TIMEOUT_MS
  );

  test.skipIf(Bun.which('openssl') === null)(
    'a server with a private certificate is verified and stopped after the certificate is replaced',
    async () => {
      const { dir, env } = setup();
      const tls = issuePrivateCertificate(dir);
      const cert = join(dir, 'served.pem');
      const key = join(dir, 'served.key');
      writeFileSync(cert, tls.cert, 'utf-8');
      writeFileSync(key, tls.key, 'utf-8');
      const port = await freePort();
      const started = await runCli(
        ['server', 'start', '--daemon', '--port', port, '--json'],
        { ...env, DISPATCH_MCP_TLS_CERT: cert, DISPATCH_MCP_TLS_KEY: key }
      );
      cleanups.push(async () => {
        await stopRunningServer(env);
      });
      expect(started.exitCode).toBe(0);
      const state = readServerState(env);
      expect(state?.mcpUrl).toStartWith('https://');
      const localHealth = new URL(state?.localHealthUrl ?? '');
      expect(localHealth.hostname).toBe('127.0.0.1');
      // Only the health answer is served there.
      const mcp = await fetch(new URL('/mcp', localHealth));
      expect(mcp.status).toBe(404);

      // Later commands see neither the environment nor the original files.
      const renewed = issuePrivateCertificate(dir);
      writeFileSync(cert, renewed.cert, 'utf-8');
      writeFileSync(key, renewed.key, 'utf-8');
      expect(await getServerStatus(env)).toMatchObject({
        healthy: true,
        state: 'running',
      });
      expect(await stopRunningServer(env)).toMatchObject({ stopped: true });
      expect(readServerState(env)).toBeNull();
    },
    PROCESS_TEST_TIMEOUT_MS
  );

  test(
    'the health check asks only the recorded address and sends no credentials',
    async () => {
      const { env } = setup();
      writeDispatchConfig({ bearerToken: BEARER_TOKEN }, env).unwrap();
      const elsewhere: string[] = [];
      const other = Bun.serve({
        fetch: (request) => {
          elsewhere.push(request.url);
          return Response.json({
            instanceId: 'recorded-instance',
            ok: true,
            pid: process.pid,
          });
        },
        hostname: '127.0.0.1',
        port: 0,
      });
      cleanups.push(() => other.stop(true));
      const headers: string[] = [];
      let redirects = false;
      const recorded = Bun.serve({
        fetch: (request) => {
          headers.push(...request.headers.keys());
          return redirects
            ? Response.redirect(`http://127.0.0.1:${String(other.port)}/health`)
            : Response.json({
                instanceId: 'recorded-instance',
                ok: true,
                pid: process.pid,
              });
        },
        hostname: '127.0.0.1',
        port: 0,
      });
      cleanups.push(() => recorded.stop(true));
      recordServer(env, { pid: process.pid, port: Number(recorded.port) });

      // A proxy configured for other traffic is not asked about a local server.
      const proxy = `http://127.0.0.1:${String(other.port)}`;
      const status = await runCli(['server', 'status', '--json'], {
        ...env,
        HTTP_PROXY: proxy,
        NO_PROXY: '',
        http_proxy: proxy,
        no_proxy: '',
      });
      expect(JSON.parse(status.stdout)).toMatchObject({ state: 'running' });
      expect(headers.toSorted()).toEqual(['connection', 'host']);

      redirects = true;
      expect(await getServerStatus(env)).toMatchObject({ state: 'stopped' });
      expect(elsewhere).toEqual([]);
    },
    PROCESS_TEST_TIMEOUT_MS
  );

  test(
    'start --daemon reports success only once the server answers',
    async () => {
      const { env } = setup();
      const occupied = Bun.serve({
        fetch: () => new Response('busy'),
        hostname: '127.0.0.1',
        port: 0,
      });
      cleanups.push(() => occupied.stop(true));
      const port = String(occupied.port);

      const failed = await runCli(
        ['server', 'start', '--daemon', '--port', port],
        env
      );
      expect(failed.exitCode).toBe(1);
      expect(failed.stdout).not.toContain('Started');
      expect(failed.stderr).toContain(resolveServerLogPath(env));
      expect(readServerState(env)).toBeNull();

      await occupied.stop(true);
      const started = await runCli(
        ['server', 'start', '--daemon', '--port', port, '--json'],
        env
      );
      cleanups.push(async () => {
        await stopRunningServer(env);
      });
      expect(started.exitCode).toBe(0);
      const report = JSON.parse(started.stdout);
      expect(report).toMatchObject({ daemon: true, started: true });
      expect(readServerState(env)?.pid).toBe(report.pid);
      expect(await getServerStatus(env)).toMatchObject({ state: 'running' });
      expect(await stopRunningServer(env)).toMatchObject({ stopped: true });
    },
    PROCESS_TEST_TIMEOUT_MS
  );

  test(
    'a host name is saved once the server has started, not when the start fails',
    async () => {
      const { env } = setup();
      const savedName = () => readDispatchConfig(env).unwrap().hostName;
      const occupied = Bun.serve({
        fetch: () => new Response('busy'),
        hostname: '127.0.0.1',
        port: 0,
      });
      cleanups.push(() => occupied.stop(true));
      const port = String(occupied.port);
      writeDispatchConfig(
        { bearerToken: BEARER_TOKEN, hostName: 'studio' },
        env
      ).unwrap();
      const start = async (...flags: string[]): Promise<number> => {
        const { exitCode } = await runCli(
          ['server', 'start', '--host-name', 'mini', '--port', port, ...flags],
          env
        );
        return exitCode;
      };

      expect(await start()).not.toBe(0);
      expect(savedName()).toBe('studio');
      expect(await start('--daemon')).toBe(1);
      expect(savedName()).toBe('studio');

      await occupied.stop(true);
      cleanups.push(async () => {
        await stopRunningServer(env);
      });
      expect(await start('--daemon')).toBe(0);
      expect(readServerState(env)?.hostName).toBe('mini');
      expect(savedName()).toBe('mini');
      expect(await stopRunningServer(env)).toMatchObject({ stopped: true });
    },
    PROCESS_TEST_TIMEOUT_MS
  );
});
