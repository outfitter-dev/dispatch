#!/usr/bin/env bun

import { lstatSync, readFileSync } from 'node:fs';

import {
  defaultHookStateDir,
  startWorkerDaemon,
} from '../src/daemon/worker-daemon.js';
import type { WorkerDaemonHandle } from '../src/daemon/worker-daemon.js';
import { createLifecycleWebhookEmitter } from '../src/events/webhooks.js';
import { invocationId } from '../src/hosted/gateway.js';
import { hostedSocketPath, startDispatchServer } from '../src/hosted/server.js';
import { startOperatorMcpHttpServer } from '../src/http/operator-mcp.js';
import type { OperatorMcpHttpServerHandle } from '../src/http/operator-mcp.js';
import { openIdentityStoreScope } from '../src/services/identity.js';
import { validateIdentityId } from '../src/store/identity/ids.js';

const [command, id, ...rest] = process.argv.slice(2);
const {
  DISPATCH_AUTO_DELIVERY_SENDERS: autoSendersRaw,
  DISPATCH_DRAFT_WAIT_MS: draftWaitRaw,
  DISPATCH_HOSTED_GATEWAY: gateway,
  DISPATCH_HOSTED_STATE_DIR: directory,
  DISPATCH_HOSTED_HOST_ID: hostEnv,
  DISPATCH_HOSTED_STATION_ID: legacyStationEnv,
  DISPATCH_HOSTED_HOST_TOKEN: tokenEnv,
  DISPATCH_HOSTED_STATION_TOKEN: legacyTokenEnv,
  DISPATCH_MCP_ALLOW_PLAINTEXT_NON_LOOPBACK: mcpAllowPlaintextRaw,
  DISPATCH_MCP_ALLOWED_HOSTS: mcpAllowedHostsRaw,
  DISPATCH_MCP_BEARER_TOKEN: mcpBearerToken,
  DISPATCH_MCP_BIND: mcpBind,
  DISPATCH_MCP_PORT: mcpPortRaw,
  DISPATCH_MCP_TLS_CERT: mcpTlsCertPath,
  DISPATCH_MCP_TLS_KEY: mcpTlsKeyPath,
  DISPATCH_POLL_MS: pollMsRaw,
  DISPATCH_REX_SERVER: rexServer,
  DISPATCH_HOST_NAME: hostNameEnv,
  DISPATCH_STATION_NAME: legacyStationNameEnv,
  DISPATCH_WEBHOOK_ALLOW_PRIVATE: webhookAllowPrivate,
  DISPATCH_WEBHOOK_SECRET: webhookSecret,
  DISPATCH_WEBHOOK_URL: webhookUrl,
} = process.env;

const host = hostEnv ?? legacyStationEnv;
const token = tokenEnv ?? legacyTokenEnv;
const hostName = hostNameEnv ?? legacyStationNameEnv;

const parseCsvList = (raw: string | undefined): string[] | undefined => {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
};

const parseOptionalNonNegativeInt = (
  raw: string | undefined
): number | undefined => {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer, got "${raw}"`);
  }
  return value;
};

try {
  if (
    (command === 'worker' || command === 'mcp-http') &&
    id === undefined &&
    rest.length === 0
  ) {
    const cwd = process.cwd();
    const opened = await openIdentityStoreScope({ cwd, env: process.env });
    const scope = opened.unwrap();
    const { identity } = scope;
    let mcpServer: OperatorMcpHttpServerHandle | null = null;
    let daemon: WorkerDaemonHandle | null = null;
    try {
      const ensuredHost = identity
        .ensureHost({ name: hostName ?? 'local' })
        .unwrap();
      if (command === 'mcp-http' || mcpBearerToken !== undefined) {
        if (!mcpBearerToken) {
          throw new Error(
            'Set DISPATCH_MCP_BEARER_TOKEN (minimum 24 characters) to serve the operator HTTP MCP endpoint'
          );
        }
        const tls =
          mcpTlsCertPath && mcpTlsKeyPath
            ? {
                cert: readFileSync(mcpTlsCertPath, 'utf-8'),
                key: readFileSync(mcpTlsKeyPath, 'utf-8'),
              }
            : undefined;
        mcpServer = startOperatorMcpHttpServer({
          allowPlaintextNonLoopback:
            mcpAllowPlaintextRaw === '1' || mcpAllowPlaintextRaw === 'true',
          allowedHosts: parseCsvList(mcpAllowedHostsRaw),
          bearerToken: mcpBearerToken,
          hostId: ensuredHost.id,
          hostname: mcpBind,
          identity,
          port: parseOptionalNonNegativeInt(mcpPortRaw),
          tls,
          usageEnv: process.env,
        }).unwrap();
        process.stdout.write(
          `Dispatch operator MCP listening on ${mcpServer.mcpUrl}\n`
        );
      }
      const approvedList = parseCsvList(autoSendersRaw);
      const webhookEmitter =
        webhookUrl && webhookSecret
          ? createLifecycleWebhookEmitter({
              database: identity.databaseConnection(),
              targets: [
                {
                  allowPrivateNetwork: webhookAllowPrivate === '1',
                  secret: webhookSecret,
                  url: webhookUrl,
                },
              ],
            }).unwrap()
          : undefined;
      daemon =
        command === 'worker'
          ? startWorkerDaemon({
              approvedSenderActorIds:
                approvedList === undefined ? undefined : new Set(approvedList),
              claudePath: process.env.DISPATCH_CLAUDE_PATH,
              draftQuietWindowMs: parseOptionalNonNegativeInt(draftWaitRaw),
              hookStateDir: defaultHookStateDir(process.env),
              hostId: ensuredHost.id,
              identity,
              notifyThreadIds: new Set(
                parseCsvList(process.env.DISPATCH_NOTIFY_THREADS)
              ),
              pollIntervalMs: parseOptionalNonNegativeInt(pollMsRaw),
              rexServer,
              webhookEmitter,
            })
          : null;
      if (daemon !== null) {
        await daemon.runTick();
      }
      const shutdown = Promise.withResolvers<null>();
      process.once('SIGINT', () => shutdown.resolve(null));
      process.once('SIGTERM', () => shutdown.resolve(null));
      await shutdown.promise;
    } finally {
      // Also on a failed first tick: a daemon left running would keep polling
      // a drained store and hold the failed process open.
      try {
        if (daemon !== null) {
          await daemon.stop();
        }
      } finally {
        if (mcpServer !== null) {
          await mcpServer.stop();
        }
        await scope.drain();
      }
    }
  } else if (!directory || rest.length > 0) {
    throw new Error(
      'Set DISPATCH_HOSTED_STATE_DIR and use serve, status, approve <invocation-id>, or run worker / mcp-http'
    );
  } else if (command === 'serve' && id === undefined) {
    if (!gateway || !token) {
      throw new Error(
        'Set DISPATCH_HOSTED_GATEWAY and DISPATCH_HOSTED_HOST_TOKEN'
      );
    }
    process.umask(0o077);
    if (host !== undefined) {
      if (validateIdentityId(host, 'ho').isErr()) {
        throw new Error('DISPATCH_HOSTED_HOST_ID must be a canonical host ID');
      }
      const cwd = process.cwd();
      const opened = await openIdentityStoreScope({ cwd, env: process.env });
      const scope = opened.unwrap();
      const { identity } = scope;
      try {
        if (!identity.hasHost(host)) {
          throw new Error('The hosted host is not enrolled on this machine');
        }
      } finally {
        await scope.drain();
      }
    }
    const server = await startDispatchServer(directory, gateway, token, host);
    const shutdown = Promise.withResolvers<null>();
    process.once('SIGINT', () => shutdown.resolve(null));
    process.once('SIGTERM', () => shutdown.resolve(null));
    await shutdown.promise;
    await server.stop();
  } else if (
    (command === 'status' && id === undefined) ||
    (command === 'approve' && invocationId.safeParse(id).success)
  ) {
    const unix = hostedSocketPath(directory);
    const stats = lstatSync(unix);
    if (
      !stats.isSocket() ||
      stats.uid !== process.getuid?.() ||
      stats.mode % 0o1000 !== 0o600
    ) {
      throw new Error('The Dispatch socket is not private');
    }
    const path = command === 'approve' ? `/approve/${id}` : '/status';
    const response = await fetch(`http://localhost${path}`, {
      method: command === 'approve' ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      unix,
    });
    process.stdout.write(`${await response.text()}\n`);
    process.exitCode = response.ok ? 0 : 1;
  } else {
    throw new Error('Use worker, serve, status, or approve <invocation-id>');
  }
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Dispatch server failed'}\n`
  );
  process.exitCode = 1;
}
