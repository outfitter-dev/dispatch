import { DurableObject } from 'cloudflare:workers';
import { durableObjectDatabase } from '../../src/hosted/sql.js';
import { createHostedSessionLinks } from '../../src/hosted/session-links.js';
import { createHostedCorrespondence } from '../../src/hosted/correspondence.js';
import { createHostedJwtVerifier } from '../../src/hosted/jwt.js';
import { createQuietMcp } from '../../src/hosted/quiet-mcp.js';
import { gatewayDiagnostics } from './diagnostics.js';
import { authorizedOperator, stagingContinuity } from './continuity.mjs';
import { createStagingGrantRegistry, resolveStagingGrant } from './grants.js';
import {
  createHostAuthenticator,
  eligibleHosts,
  hostScope,
} from '../../src/hosted/host-auth.js';
import { createHostRelay } from '../../src/hosted/host-relay.js';
import {
  acceptDirectorySnapshot,
  readDirectoryRecipients,
  resolveDirectoryTarget,
  resolveDedicatedDirectorySession,
} from '../../src/hosted/directory.js';

const read = (value) => JSON.parse(value || '[]');
const scopeFor = ({ tenantId, grantId, actorId }) => ({
  actorId,
  grantId,
  tenantId,
});
export class QuietStaging extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.serve = stagingContinuity(ctx, env, (gate, fresh) => {
      this.#initialize(ctx, env, gate, fresh);
      return { fetch: (request) => this.#dispatch(request) };
    });
  }
  fetch(request) {
    return this.serve(request);
  }
  #initialize(ctx, env, gate, fresh) {
    this.gate = gate;
    const db = durableObjectDatabase(ctx.storage);
    const credentials = () => read(env.HOST_CREDENTIALS_JSON);
    const authorities = () =>
      eligibleHosts(
        read(env.DIRECTORY_AUTHORITIES_JSON),
        credentials(),
        Date.now()
      );
    const { grants, replaceGrants } = createStagingGrantRegistry(
      db,
      env.AUTH_ISSUER,
      read(env.GRANTS_JSON),
      fresh
    );
    db.run(
      'CREATE TABLE IF NOT EXISTS staging_directory (host TEXT PRIMARY KEY, publication TEXT NOT NULL) STRICT'
    );
    this.replaceGrants = replaceGrants;
    const publicationFor = (host) => {
      const row = db
        .query('SELECT publication FROM staging_directory WHERE host = ?')
        .get(hostScope(host));
      return row ? JSON.parse(row.publication) : null;
    };
    this.diagnostics = () =>
      gatewayDiagnostics({
        authorities: read(env.DIRECTORY_AUTHORITIES_JSON),
        credentials: credentials(),
        database: db,
        grants: grants(),
        now: Date.now(),
        observe: this.relay.observe,
        publication: publicationFor,
      });
    const publications = () =>
      db
        .query('SELECT publication FROM staging_directory')
        .all()
        .map((row) => JSON.parse(row.publication));
    const target = (principal, id) =>
      resolveDirectoryTarget(
        publications(),
        authorities(),
        scopeFor(principal),
        id,
        Date.now(),
        300_000
      );
    const exclusive = env.CONNECTOR_ACCESS === 'exclusive';
    const currentMailbox = (principal) =>
      resolveDedicatedDirectorySession(
        publications(),
        authorities(),
        scopeFor(principal),
        Date.now(),
        300_000
      );
    const dedicated = (principal) =>
      exclusive ? currentMailbox(principal) : null;
    const links = createHostedSessionLinks(db, {
      deliverChallenge: () =>
        Promise.reject(new Error('challenge_transport_unavailable')),
      resolveTarget: target,
    });
    const mailbox = createHostedCorrespondence({
      database: db,
      resolveSender: dedicated,
      resolveTarget: (caller, id) => {
        if (dedicated(caller)?.conversationId === id) {
          return null;
        }
        try {
          const {
            bindingGeneration,
            contractHash,
            hostId,
            hostIncarnation,
            id: targetId,
            routeFingerprint,
          } = target(caller, id);
          return {
            bindingGeneration,
            contractHash,
            hostId,
            hostIncarnation,
            id: targetId,
            routeFingerprint,
          };
        } catch {
          return null;
        }
      },
    });
    this.authenticateHost = createHostAuthenticator(credentials);
    this.relay = createHostRelay({
      authenticate: this.authenticateHost,
      authorizeOperation: (host, envelope) => {
        const active = grants().some(
          (grant) =>
            grant.active === true &&
            grant.tenantId === envelope.tenantId &&
            grant.grantId === envelope.grantId &&
            grant.actorId === envelope.actorId &&
            grant.scopes.includes('dispatch:message:send') &&
            grant.scopes.includes('dispatch:message:read')
        );
        if (!active || host.tenantId !== envelope.tenantId) {
          return false;
        }
        try {
          const origin = dedicated(envelope);
          if (!origin || !mailbox.matchesOrigin(envelope.receipt.id, origin)) {
            return false;
          }
          const current = target(envelope, envelope.receipt.target.id);
          const frozen = envelope.receipt.target;
          return (
            current.hostId === host.hostId &&
            current.hostIncarnation === host.incarnation &&
            current.bindingGeneration === frozen.bindingGeneration &&
            current.routeFingerprint === frozen.routeFingerprint &&
            current.contractHash === frozen.contractHash
          );
        } catch {
          return false;
        }
      },
      database: db,
      isHostCurrent: (host) =>
        authorities().some(
          (value) =>
            value.hostId === host.hostId &&
            value.incarnation === host.incarnation &&
            value.tenantId === host.tenantId
        ),
      mailbox,
      publishDirectory: (host, snapshot) => {
        const authority = authorities().find(
          (value) =>
            value.hostId === host.hostId &&
            value.incarnation === host.incarnation &&
            value.tenantId === host.tenantId
        );
        if (!authority) {
          throw new Error('host_unavailable');
        }
        return db
          .transaction(() => {
            const publication = acceptDirectorySnapshot(
              publicationFor(host),
              snapshot,
              authority,
              Date.now()
            );
            db.run(
              'INSERT INTO staging_directory(host, publication) VALUES (?,?) ON CONFLICT(host) DO UPDATE SET publication = excluded.publication',
              [hostScope(host), JSON.stringify(publication)]
            );
            return {
              hostId: host.hostId,
              incarnation: host.incarnation,
              sequence: publication.snapshot.sequence,
            };
          })
          .immediate();
      },
    });
    const verifyAccessToken = createHostedJwtVerifier({
      audience: env.MCP_AUDIENCE,
      issuer: env.AUTH_ISSUER,
      jwksUrl: env.AUTH_JWKS_URL,
      resolveGrant: (identity) =>
        Promise.resolve(resolveStagingGrant(grants(), identity)),
    });
    this.service = createQuietMcp({
      audience: env.MCP_AUDIENCE,
      connector: exclusive ? 'correspondence' : 'inventory',
      inventory: (scope) => {
        const origin = currentMailbox(scope);
        if (exclusive && !origin) {
          return [];
        }
        return readDirectoryRecipients(
          publications(),
          authorities(),
          scope,
          Date.now(),
          300_000
        ).filter(({ id }) => id !== origin?.conversationId);
      },
      issuer: env.AUTH_ISSUER,
      links,
      mailbox: {
        ...mailbox,
        admit: (caller, capability, request) => {
          // Keep each cleanup transaction bounded. Logical expiry applies even
          // with no new traffic or more than one batch awaiting cleanup.
          mailbox.purgeExpired();
          const receipt = mailbox.admit(caller, capability, request);
          this.relay.notify({
            hostId: receipt.target.hostId,
            incarnation: receipt.target.hostIncarnation,
            tenantId: caller.tenantId,
          });
          return receipt;
        },
      },
      resolveDedicatedSession: exclusive
        ? (principal) => Promise.resolve(dedicated(principal))
        : undefined,
      verifyAccessToken,
    });
  }
  async #receive(connection, server, data) {
    try {
      await this.gate.run(() => connection.receive(data));
    } catch {
      connection.close();
      server.close(1008, 'Station unavailable');
    }
  }
  async #dispatch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/operator/grants' || path === '/operator/status') {
      if (!authorizedOperator(request, this.env)) {
        return new Response(null, { status: 401 });
      }
      if (path === '/operator/status') {
        if (request.method !== 'GET') {
          return new Response(null, { status: 405 });
        }
        return Response.json(
          {
            ...this.diagnostics(),
            sqliteBytes: this.ctx.storage.sql.databaseSize,
          },
          {
            headers: { 'cache-control': 'no-store' },
          }
        );
      }
      if (request.method !== 'PUT') {
        return new Response(null, { status: 405 });
      }
      const raw = await request.text();
      if (raw.length > 65_536) {
        return new Response(null, { status: 413 });
      }
      try {
        this.replaceGrants(JSON.parse(raw));
        return Response.json({ updated: true });
      } catch {
        return Response.json({ error: 'invalid_grants' }, { status: 400 });
      }
    }
    if (
      /^\/hosts\/[^/]+\/connect$/.test(path) &&
      request.headers.get('upgrade')?.toLowerCase() === 'websocket'
    ) {
      const session = this.authenticateHost(request);
      if (!session || path.split('/')[2] !== session.host.hostId) {
        return new Response(null, { status: 401 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      let connection;
      try {
        connection = this.relay.accept(session, server);
      } catch (error) {
        server.close(
          // An old lease can linger after a network change. Wait for it
          // to expire without evicting its owner or disabling reconnects.
          error instanceof Error && error.message === 'host_unavailable'
            ? 1008
            : 1011,
          'Host unavailable'
        );
        return new Response(null, { status: 101, webSocket: client });
      }
      server.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          this.ctx.waitUntil(this.#receive(connection, server, event.data));
        } else {
          server.close(1008, 'Invalid frame');
        }
      });
      server.addEventListener('close', () => connection.close());
      server.addEventListener('error', () => connection.close());
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path.startsWith('/hosts/')) {
      return this.relay.fetch(request);
    }
    return this.service.fetch(request);
  }
}
export default {
  fetch(request, env) {
    if (!env.AUTH_ISSUER || !env.AUTH_JWKS_URL || !env.MCP_AUDIENCE) {
      return new Response('staging_not_configured', { status: 503 });
    }
    const id = env.QUIET.idFromName('isolated-acceptance');
    return env.QUIET.get(id).fetch(request);
  },
};
