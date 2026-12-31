import { expect, test } from 'bun:test';
import {
  chmodSync,
  openSync,
  closeSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setup } from './local-correspondence-fixture.js';

test('station controls are local, fail closed and can disable a station without opening its identity or requiring a credential', () => {
  const f = setup();
  const root = mkdtempSync(join(tmpdir(), 'dispatch-control-'));
  const controlPath = join(root, 'control.sqlite');
  const configPath = join(root, 'settings.json');
  const configuration = {
    controlPath,
    host: {
      claudePath: '/not-an-executable',
      expectedContractHash: 'a'.repeat(64),
      gatewayOrigin: 'https://staging.example.test',
      host: f.host,
      senderMappings: [],
    },
    identityPath: f.database.filename,
  };
  const call = (name: string, ...args: string[]) =>
    Bun.spawnSync({
      cmd: [
        process.execPath,
        '--no-env-file',
        `fixtures/hosted-correspondence/${name}.ts`,
        ...args,
      ],
      env: {
        DISPATCH_HOSTED_CONFIG: configPath,
        DISPATCH_NO_UPDATE_CHECK: '1',
        HOME: root,
      },
      timeout: 4000,
    });
  const operate = (action: string) => {
    const result = call('control', action);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).not.toContain(root);
    return JSON.parse(result.stdout.toString());
  };
  try {
    writeFileSync(configPath, JSON.stringify(configuration), { mode: 0o600 });
    const preview = operate('preview');
    expect(preview.observer).toBe('configuration');
    expect(preview.senderMappings).toBe(0);
    expect(preview.directoryEntryFields).toContain('label');
    expect(preview.directoryEntryFields).toContain('routeFingerprint');
    expect(JSON.stringify(preview)).not.toContain(f.host.hostId);
    expect(JSON.stringify(preview)).not.toContain('staging.example.test');
    expect(existsSync(controlPath)).toBe(false);
    for (const change of [
      { gatewayOrigin: 'https://staging.example.test/mcp' },
      { gatewayOrigin: 'http://staging.example.test' },
      { host: { ...f.host, hostId: 'invalid/id' } },
    ]) {
      writeFileSync(
        configPath,
        JSON.stringify({
          ...configuration,
          host: { ...configuration.host, ...change },
        })
      );
      const invalid = call('control', 'preview');
      expect(invalid.exitCode).not.toBe(0);
      expect(invalid.stdout.toString()).toBe('');
      expect(invalid.stderr.toString()).not.toContain('staging.example.test');
      expect(call('control', 'enroll').exitCode).not.toBe(0);
      expect(existsSync(controlPath)).toBe(false);
    }
    writeFileSync(configPath, JSON.stringify(configuration));
    expect(call('control', 'status').exitCode).not.toBe(0);
    expect(call('control', 'enroll', 'extra').exitCode).not.toBe(0);
    writeFileSync(
      configPath,
      JSON.stringify({
        ...configuration,
        identityPath: join(root, 'absent.sqlite'),
      })
    );
    expect(call('control', 'enroll').exitCode).not.toBe(0);
    expect(existsSync(controlPath)).toBe(false);
    writeFileSync(configPath, JSON.stringify(configuration));
    expect(operate('enroll')).toMatchObject({
      checkpoint: 'sealed',
      ingress: 'disabled',
    });
    expect(statSync(controlPath).mode % 0o1000).toBe(0o600);
    expect(call('control', 'enroll').exitCode).not.toBe(0);
    expect(operate('enable').ingress).toBe('enabled');
    writeFileSync(
      configPath,
      JSON.stringify({
        ...configuration,
        identityPath: join(root, 'missing.sqlite'),
      })
    );
    expect(operate('disable').ingress).toBe('disabled');
    const launcher = call('host');
    expect(launcher.exitCode).not.toBe(0);
    expect(launcher.stderr.toString()).toContain('ingress_disabled');
    expect(launcher.stderr.toString()).not.toContain(root);
    expect(operate('status').ingress).toBe('disabled');
    chmodSync(controlPath, 0o644);
    expect(call('control', 'enable').exitCode).not.toBe(0);
    expect(statSync(controlPath).mode % 0o1000).toBe(0o644);
  } finally {
    f.close();
    rmSync(root, { force: true, recursive: true });
  }
}, 15_000);

test('a synthetic launcher shut down during its first handshake releases the checkpoint', async () => {
  const f = setup();
  const root = mkdtempSync(join(tmpdir(), 'dispatch-shutdown-'));
  const configPath = join(root, 'settings.json');
  const seen = Promise.withResolvers<null>();
  const server = Bun.serve({
    fetch(request, instance) {
      if (!instance.upgrade(request)) {
        return new Response(null, { status: 404 });
      }
    },
    hostname: '127.0.0.1',
    port: 0,
    websocket: {
      message(_socket, data) {
        if (JSON.parse(String(data)).type === 'resume') {
          seen.resolve(null);
        }
      },
    },
  });
  const env = {
    DISPATCH_HOSTED_CONFIG: configPath,
    DISPATCH_NO_UPDATE_CHECK: '1',
    HOME: root,
  };
  const call = (action: string) =>
    Bun.spawnSync({
      cmd: [
        process.execPath,
        '--no-env-file',
        'fixtures/hosted-correspondence/control.ts',
        action,
      ],
      env,
      timeout: 4000,
    });
  try {
    writeFileSync(
      configPath,
      JSON.stringify({
        controlPath: join(root, 'control.sqlite'),
        host: {
          claudePath: '/unavailable',
          expectedContractHash: 'a'.repeat(64),
          gatewayOrigin: server.url.origin,
          host: f.host,
          senderMappings: [],
        },
        identityPath: f.database.filename,
      }),
      { mode: 0o600 }
    );
    expect(call('enroll').exitCode).toBe(0);
    expect(call('enable').exitCode).toBe(0);
    const tokenFile = join(root, 'synthetic');
    writeFileSync(tokenFile, crypto.randomUUID(), { mode: 0o600 });
    const descriptor = openSync(tokenFile, 'r');
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        '--no-env-file',
        'fixtures/hosted-correspondence/host.ts',
      ],
      env,
      stderr: 'pipe',
      stdin: descriptor,
      stdout: 'pipe',
      timeout: 5000,
    });
    closeSync(descriptor);
    const timer = setTimeout(
      () => seen.reject(new Error('handshake_missing')),
      3500
    );
    try {
      await seen.promise;
      child.kill('SIGTERM');
      expect(await child.exited).toBe(0);
      expect(JSON.parse(call('status').stdout.toString()).checkpoint).toBe(
        'sealed'
      );
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) {
        child.kill();
      }
      await child.exited;
    }
  } finally {
    f.close();
    await server.stop(true);
    rmSync(root, { force: true, recursive: true });
  }
}, 12_000);

test('launcher credentials never enter the native child environment', () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-probe-'));
  const path = join(root, 'synthetic');
  const check = (legacy = false) => {
    const descriptor = openSync(path, 'r');
    try {
      return Bun.spawnSync({
        cmd: [
          process.execPath,
          '--no-env-file',
          '-e',
          `
          import {takeHostToken} from './fixtures/hosted-correspondence/configuration.ts';
          if(!takeHostToken()) process.exit(2);
          const probe=Bun.spawnSync([process.execPath,'--no-env-file','-e','process.exit(process.env.DISPATCH_HOSTED_HOST_TOKEN ? 3 : 0)']);
          process.exit(probe.exitCode);
        `,
        ],
        env: {
          DISPATCH_NO_UPDATE_CHECK: '1',
          HOME: root,
          ...(legacy
            ? { DISPATCH_HOSTED_HOST_TOKEN: crypto.randomUUID() }
            : {}),
        },
        stdin: descriptor,
        timeout: 4000,
      }).exitCode;
    } finally {
      closeSync(descriptor);
    }
  };
  try {
    writeFileSync(path, `${crypto.randomUUID()}\n`, { mode: 0o600 });
    expect(check()).toBe(0);
    expect(check(true)).toBe(2);
    chmodSync(path, 0o644);
    expect(check()).toBe(2);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
