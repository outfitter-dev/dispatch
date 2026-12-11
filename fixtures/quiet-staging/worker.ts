import { DurableObject } from 'cloudflare:workers';
import { durableObjectDatabase } from '../../src/hosted/sql.js';
import { createHostedSessionLinks } from '../../src/hosted/session-links.js';
import { createHostedCorrespondence } from '../../src/hosted/correspondence.js';
import { createHostedJwtVerifier } from '../../src/hosted/jwt.js';
import { createQuietMcp } from '../../src/hosted/quiet-mcp.js';
import type {
  DirectoryAuthority,
  DirectoryPublication,
  DirectoryScope,
} from '../../src/hosted/directory.js';
import type { HostCredential } from '../../src/hosted/host-auth.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { createHostAuthenticator } from '../../src/hosted/host-auth.js';
import { hostScope } from '../../src/hosted/host-auth.js';
import { createHostRelay } from '../../src/hosted/host-relay.js';
import {
  acceptDirectorySnapshot,
  readDirectoryRows,
  resolveDirectoryTarget,
  resolveDedicatedDirectorySession,
} from '../../src/hosted/directory.js';

interface StagingGrant {
  active: boolean;
  subject: string;
  clientId: string;
  oauthGrantId?: string;
  tenantId: string;
  grantId: string;
  actorId: string;
  scopes: string[];
}
interface Env {
  QUIET: DurableObjectNamespace;
  AUTH_ISSUER: string;
  AUTH_JWKS_URL: string;
  MCP_AUDIENCE: string;
  GRANTS_JSON: string;
  HOST_CREDENTIALS_JSON: string;
  DIRECTORY_AUTHORITIES_JSON: string;
  OPERATOR_TOKEN_HASH?: string;
}

export class QuietStaging extends DurableObject<Env> {
  private service: ReturnType<typeof createQuietMcp>;
  private relay: ReturnType<typeof createHostRelay>;
  private replaceGrants: (input: unknown) => void;
  private authenticateHost: ReturnType<typeof createHostAuthenticator>;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const db = durableObjectDatabase(ctx.storage);
    db.run(
      'CREATE TABLE IF NOT EXISTS staging_directory (host TEXT PRIMARY KEY, publication TEXT NOT NULL) STRICT'
    );
    const read = <T>(value: string | undefined): T[] =>
      JSON.parse(value || '[]');
    const authorities = () =>
      read<DirectoryAuthority>(env.DIRECTORY_AUTHORITIES_JSON);
    const credentials = () => read<HostCredential>(env.HOST_CREDENTIALS_JSON);
    db.run(
      'CREATE TABLE IF NOT EXISTS staging_grants (id INTEGER PRIMARY KEY CHECK(id = 1), grants TEXT NOT NULL) STRICT'
    );
    db.run('INSERT OR IGNORE INTO staging_grants(id, grants) VALUES (1, ?)', [
      env.GRANTS_JSON || '[]',
    ]);
    const grants = (): StagingGrant[] =>
      JSON.parse(
        db
          .query<{ grants: string }>(
            'SELECT grants FROM staging_grants WHERE id = 1'
          )
          .get()!.grants
      );
    this.replaceGrants = (input) => {
      const grant = z.strictObject({
        active: z.boolean(),
        subject: z.string().min(1).max(256),
        clientId: z.string().min(1).max(2048),
        oauthGrantId: z.string().min(1).max(256).optional(),
        tenantId: z.string().min(1).max(256),
        grantId: z.string().min(1).max(256),
        actorId: z.string().min(1).max(256),
        scopes: z
          .array(z.string().regex(/^dispatch:[a-z][a-z0-9:-]{0,127}$/))
          .max(100),
      });
      const values = z.array(grant).max(100).parse(input);
      const keys = values.map((value) =>
        JSON.stringify([value.subject, value.clientId, value.oauthGrantId])
      );
      if (new Set(keys).size !== keys.length)
        throw new Error('duplicate_grant_identity');
      db.run('UPDATE staging_grants SET grants = ? WHERE id = 1', [
        JSON.stringify(values),
      ]);
    };
    const publications = (): DirectoryPublication[] =>
      db
        .query<{ publication: string }>(
          'SELECT publication FROM staging_directory'
        )
        .all()
        .map((row) => JSON.parse(row.publication));
    const scopeFor = ({
      tenantId,
      grantId,
      actorId,
    }: DirectoryScope): DirectoryScope => ({ tenantId, grantId, actorId });
    const target = (principal: DirectoryScope, id: string) =>
      resolveDirectoryTarget(
        publications(),
        authorities(),
        scopeFor(principal),
        id,
        Date.now(),
        300000
      );
    const dedicated = (principal: DirectoryScope) =>
      resolveDedicatedDirectorySession(
        publications(),
        authorities(),
        scopeFor(principal),
        Date.now(),
        300000
      );
    const links = createHostedSessionLinks(db, {
      resolveTarget: target,
      // Shared connector linking requires an authenticated host challenge transport.
      deliverChallenge: async () => {
        throw new Error('challenge_transport_unavailable');
      },
    });
    const mailbox = createHostedCorrespondence({
      database: db,
      resolveTarget: (caller, id) => {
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
      resolveSender: (caller, capability) => {
        if (!capability) return dedicated(caller);
        try {
          return links.authorize(caller, caller.sessionMarker, capability);
        } catch {
          return null;
        }
      },
    });
    this.authenticateHost = createHostAuthenticator(credentials);
    this.relay = createHostRelay({
      database: db,
      mailbox,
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
        if (!active || host.tenantId !== envelope.tenantId) return false;
        try {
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
      authenticate: this.authenticateHost,
      isHostCurrent: (host) =>
        authorities().some(
          (value) =>
            value.hostId === host.hostId &&
            value.incarnation === host.incarnation &&
            value.tenantId === host.tenantId
        ),
      publishDirectory: (host, snapshot) => {
        const authority = authorities().find(
          (value) =>
            value.hostId === host.hostId &&
            value.incarnation === host.incarnation &&
            value.tenantId === host.tenantId
        );
        if (!authority) throw new Error('host_unavailable');
        return db
          .transaction(() => {
            const old = db
              .query<{ publication: string }, [string]>(
                'SELECT publication FROM staging_directory WHERE host = ?'
              )
              .get(hostScope(host));
            const publication = acceptDirectorySnapshot(
              old ? JSON.parse(old.publication) : null,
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
      issuer: env.AUTH_ISSUER,
      audience: env.MCP_AUDIENCE,
      jwksUrl: env.AUTH_JWKS_URL,
      resolveGrant: async (identity) => {
        const current = grants().filter(
          (grant) =>
            grant.active === true &&
            grant.subject === identity.subject &&
            grant.clientId === identity.clientId &&
            (!grant.oauthGrantId ||
              grant.oauthGrantId === identity.oauthGrantId)
        );
        if (current.length !== 1) return null;
        const { tenantId, grantId, actorId, scopes } = current[0]!;
        return { tenantId, grantId, actorId, scopes };
      },
    });
    this.service = createQuietMcp({
      issuer: env.AUTH_ISSUER,
      audience: env.MCP_AUDIENCE,
      verifyAccessToken,
      inventory: () => {
        const scopes = new Map<string, DirectoryScope>();
        for (const authority of authorities()) {
          for (const grant of authority.grants) {
            const scope = { ...grant, tenantId: authority.tenantId };
            scopes.set(JSON.stringify(scope), scope);
          }
        }
        return [...scopes.values()].flatMap((scope) =>
          readDirectoryRows(
            publications(),
            authorities(),
            scope,
            Date.now(),
            300000
          )
        );
      },
      resolveDedicatedSession: async (principal) => dedicated(principal),
      links,
      mailbox: {
        ...mailbox,
        admit: (caller, capability, request) => {
          const receipt = mailbox.admit(caller, capability, request);
          this.relay.notify({
            tenantId: caller.tenantId,
            hostId: receipt.target.hostId,
            incarnation: receipt.target.hostIncarnation,
          });
          return receipt;
        },
      },
    });
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === '/operator/grants') {
      const token = request.headers
        .get('authorization')
        ?.match(/^Bearer (.{1,256})$/)?.[1];
      const expected = this.env.OPERATOR_TOKEN_HASH;
      if (
        !token ||
        !expected ||
        !/^[a-f0-9]{64}$/.test(expected) ||
        !timingSafeEqual(
          createHash('sha256').update(token).digest(),
          Buffer.from(expected, 'hex')
        )
      )
        return new Response(null, { status: 401 });
      if (request.method !== 'PUT') return new Response(null, { status: 405 });
      const raw = await request.text();
      if (raw.length > 65536) return new Response(null, { status: 413 });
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
      if (!session || path.split('/')[2] !== session.host.hostId)
        return new Response(null, { status: 401 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      const connection = this.relay.accept(session, server);
      server.addEventListener('message', (event) => {
        if (typeof event.data === 'string') connection.receive(event.data);
        else server.close(1008, 'Invalid frame');
      });
      server.addEventListener('close', () => connection.close());
      server.addEventListener('error', () => connection.close());
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path.startsWith('/hosts/')) return this.relay.fetch(request);
    return this.service.fetch(request);
  }
}
export default {
  async fetch(request: Request, env: Env) {
    if (!env.AUTH_ISSUER || !env.AUTH_JWKS_URL || !env.MCP_AUDIENCE)
      return new Response('staging_not_configured', { status: 503 });
    const id = env.QUIET.idFromName('isolated-acceptance');
    return env.QUIET.get(id).fetch(request);
  },
};
