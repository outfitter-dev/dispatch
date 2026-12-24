import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isPidAlive,
  readServerState,
  resolveServerLogPath,
  writeServerState,
} from '../src/cli/config.js';
import { getServerStatus, stopRunningServer } from '../src/cli/server.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliBin = join(repoRoot, 'bin', 'cli.ts');
const hostId = 'ho_0123456789abcdefghjkmnpqrs';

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
  overrides: { scheme?: string; tlsCertPath?: string } = {}
) => {
  const { scheme = 'http', ...rest } = overrides;
  writeServerState(
    {
      hostId,
      hostName: 'local',
      instanceId: 'recorded-instance',
      mcpUrl: `${scheme}://127.0.0.1:${server.port}/mcp`,
      pid: server.pid,
      startedAt: new Date().toISOString(),
      ...rest,
    },
    env
  );
};

describe('Dispatch server lifecycle', () => {
  test('a server that is too busy to answer is reported as unknown and stays recorded', async () => {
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
  });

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
    'a server with its own TLS certificate is verified and stopped',
    async () => {
      const { dir, env } = setup();
      const certPath = join(dir, 'cert.pem');
      const keyPath = join(dir, 'key.pem');
      const generated = Bun.spawnSync(
        `openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=dispatch.example.test -keyout ${keyPath} -out ${certPath}`.split(
          ' '
        ),
        { stderr: 'pipe' }
      );
      expect(generated.exitCode).toBe(0);
      const stub = await startStub({
        dir,
        instanceId: 'recorded-instance',
        tls: {
          cert: readFileSync(certPath, 'utf-8'),
          key: readFileSync(keyPath, 'utf-8'),
        },
      });

      // Without the certificate the answer cannot be trusted either way.
      recordServer(env, stub, { scheme: 'https' });
      expect(await getServerStatus(env)).toMatchObject({ state: 'unknown' });
      expect(
        await getServerStatus({ ...env, DISPATCH_MCP_TLS_CERT: certPath })
      ).toMatchObject({ state: 'running' });

      // The record names the certificate, so a plain `server stop` works.
      recordServer(env, stub, { scheme: 'https', tlsCertPath: certPath });
      expect(await getServerStatus(env)).toMatchObject({
        healthy: true,
        running: true,
        state: 'running',
      });
      expect(await stopRunningServer(env)).toMatchObject({ stopped: true });
      expect(isPidAlive(stub.pid)).toBe(false);
      expect(readServerState(env)).toBeNull();
    }
  );

  test('start --daemon reports success only once the server answers', async () => {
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
  });
});
