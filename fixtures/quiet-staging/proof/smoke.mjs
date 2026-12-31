import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { initializeFixture } from './initialize.mjs';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

export const smokeOptions = (config, bindings, script, operator) => {
  const options = convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    workers: [
      {
        bindings: {
          ...bindings,
          OPERATOR_TOKEN_HASH: createHash('sha256')
            .update(operator)
            .digest('hex'),
        },
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
        durableObjects: {
          QUIET: { className: 'QuietStaging', useSQLite: true },
        },
        modules: true,
        name: config.name,
        outboundService() {
          throw new Error('No outbound requests during smoke');
        },
        script,
      },
    ],
  });
  options.cf = false;
  return options;
};

export const smoke = async (config, bindings, script) => {
  const url = new URL(bindings.MCP_AUDIENCE);
  const resource = '/.well-known/oauth-protected-resource';
  const scopes = ['dispatch:inventory:read'];
  if (bindings.CONNECTOR_ACCESS === 'exclusive') {
    scopes.push('dispatch:message:read', 'dispatch:message:send');
  }
  const operator = randomUUID();
  const options = smokeOptions(config, bindings, script, operator);
  const local = new Miniflare(options);
  try {
    const address = await local.ready;
    assert.equal(address.hostname, '127.0.0.1');
    await initializeFixture(
      (request) => {
        const headers = new Headers(request.headers);
        headers.set('MF-Original-URL', request.url);
        headers.set('host', url.host);
        return fetch(new URL(new URL(request.url).pathname, address), {
          headers,
          method: request.method,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
      },
      url,
      operator
    );
    const call = (path, method = 'GET') =>
      fetch(new URL(path, address), {
        headers: { 'MF-Original-URL': new URL(path, url).href, host: url.host },
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    for (const path of [resource, `${resource}/mcp`]) {
      const response = await call(path);
      assert.equal(response.status, 200);
      const metadata = await response.json();
      assert.equal(metadata.resource, url.href);
      assert.deepEqual(metadata.authorization_servers, [bindings.AUTH_ISSUER]);
      assert.deepEqual(metadata.scopes_supported, scopes);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    const denied = await call('/mcp', 'POST');
    assert.equal(denied.status, 401);
    assert.equal(
      denied.headers.get('www-authenticate'),
      `Bearer resource_metadata="${url.origin}${resource}"`
    );
    await denied.body?.cancel();
    const deniedOperator = await call('/operator/grants', 'PUT');
    const host = await call('/hosts/other/directory', 'POST');
    const alternate = await call('/mcp?other');
    assert.equal(deniedOperator.status, 401);
    assert.equal(host.status, 401);
    assert.equal(alternate.status, 404);
    console.log(
      'PASS local Worker discovery, scope and anonymous refusal checks'
    );
  } finally {
    await local.dispose();
  }
};
