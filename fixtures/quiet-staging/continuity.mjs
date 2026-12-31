import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createContinuityGate,
  openContinuityWitness,
} from '../../src/hosted/continuity.js';
import { durableObjectDatabase } from '../../src/hosted/sql.js';

const internalPath = '/private/continuity';
const scope = 'isolated-acceptance';
const held = () =>
  Response.json(
    { error: 'continuity_unavailable' },
    { headers: { 'cache-control': 'no-store' }, status: 503 }
  );

export const authorizedOperator = (request, env) => {
  const token = request.headers
    .get('authorization')
    ?.match(/^Bearer (.{1,256})$/)?.[1];
  const expected = env.OPERATOR_TOKEN_HASH;
  return Boolean(
    token &&
    expected &&
    /^[a-f0-9]{64}$/.test(expected) &&
    timingSafeEqual(
      createHash('sha256').update(token).digest(),
      Buffer.from(expected, 'hex')
    )
  );
};

/** A different named object in the disposable namespace, outside any
 * permitted data-object restore. No public route selects this object. */
export const stagingContinuity = (ctx, env, initialize) => {
  const db = durableObjectDatabase(ctx.storage);
  const witnessId = env.QUIET.idFromName('isolated-continuity');
  if (ctx.id.toString() === witnessId.toString()) {
    const witness = openContinuityWitness(db);
    return async (request) => {
      if (
        request.method !== 'POST' ||
        new URL(request.url).pathname !== internalPath
      ) {
        return held();
      }
      try {
        const change = await request.json();
        if (change.scope !== scope) {
          return held();
        }
        witness.exchange(change);
        return new Response(null, { status: 204 });
      } catch {
        return held();
      }
    };
  }
  const gate = createContinuityGate(db, scope, async (change) => {
    const response = await env.QUIET.get(witnessId).fetch(
      `https://witness.invalid${internalPath}`,
      {
        body: JSON.stringify(change),
        method: 'POST',
        redirect: 'error',
      }
    );
    if (response.status !== 204) {
      throw new Error('continuity_unavailable');
    }
  });
  const open = (fresh) => {
    try {
      return db
        .transaction(() => {
          // Only the operator's initial setup may seed singletons. Constructors
          // otherwise recreate missing rows and erase evidence of a partial restore.
          if (
            !fresh &&
            !db
              .query(`SELECT 1 FROM staging_registry r, staging_grants g, hosted_link_settings l
          WHERE r.id=1 AND r.issuer=? AND g.id=1 AND l.id=1`)
              .get(env.AUTH_ISSUER)
          ) {
            throw new Error('incomplete_staging_registry');
          }
          return initialize(gate, fresh);
        })
        .immediate();
    } catch {
      throw new Error('continuity_unavailable');
    }
  };
  let service;
  return async (request) => {
    const path = new URL(request.url).pathname;
    if (path === internalPath) {
      return new Response(null, { status: 404 });
    }
    if (path === '/operator/initialize') {
      if (!authorizedOperator(request, env)) {
        return new Response(null, { status: 401 });
      }
      if (request.method !== 'PUT') {
        return new Response(null, { status: 405 });
      }
      // Enrollment is only for a fresh namespace.
      const prior = db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' LIMIT 1"
        )
        .get();
      if (prior) {
        return new Response(null, { status: 409 });
      }
      try {
        await gate.enroll();
        await gate.run(() => {
          service = open(true);
        });
        return Response.json({ initialized: true });
      } catch {
        return held();
      }
    }
    try {
      return await gate.run(() => {
        service ??= open(false);
        return service.fetch(request);
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'continuity_unavailable'
      ) {
        return held();
      }
      throw error;
    }
  };
};
