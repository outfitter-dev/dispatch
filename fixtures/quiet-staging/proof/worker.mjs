import assert from 'node:assert/strict';
import { initializeFixture } from './initialize.mjs';
import { startProofStation } from './station.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const digest = (token) => createHash('sha256').update(token).digest('hex');
const transport = globalThis.fetch;
const scope = { actorId: 'synthetic', grantId: 'isolated' };
const host = { hostId: 'fixture', incarnation: 'test-1', tenantId: 'local' };
const originId = 'test-outbox';
const authority = {
  ...host,
  dedicatedSessions: [
    {
      ...scope,
      conversationId: originId,
      operatorReference: 'synthetic-exclusive',
    },
  ],
  grants: [scope],
};
const entry = (id) => ({
  ...scope,
  bindingGeneration: 1,
  contractHash: digest('contract'),
  id,
  label: id,
  routeFingerprint: digest(id),
  state: 'active',
  tenantId: host.tenantId,
});

export const bundleFixture = async () => {
  const config = Bun.JSONC.parse(
    await Bun.file(new URL('../wrangler.jsonc', import.meta.url)).text()
  );
  const bundle = await Bun.build({
    entrypoints: [fileURLToPath(new URL(`../${config.main}`, import.meta.url))],
    external: ['node:*', 'cloudflare:*'],
    target: 'browser',
  });
  if (!bundle.success) {
    throw new AggregateError(bundle.logs, 'Local Worker build failed');
  }
  return { config, script: await bundle.outputs[0].text() };
};

export const startLocalWorker = async (auth, resource, exclusive = false) => {
  const token = randomUUID();
  const operator = randomUUID();
  const issuerKeys = `${auth.issuer}/jwks`;
  const { config, script } = await bundleFixture();
  const options = convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    workers: [
      {
        bindings: {
          AUTH_ISSUER: auth.issuer,
          AUTH_JWKS_URL: issuerKeys,
          ...(exclusive ? { CONNECTOR_ACCESS: 'exclusive' } : {}),
          DIRECTORY_AUTHORITIES_JSON: JSON.stringify(
            exclusive ? [authority] : []
          ),
          HOST_CREDENTIALS_JSON: JSON.stringify(
            exclusive
              ? [
                  {
                    expiresAt: Date.now() + 120_000,
                    host,
                    tokenHash: digest(token),
                  },
                ]
              : []
          ),
          MCP_AUDIENCE: resource,
          OPERATOR_TOKEN_HASH: digest(operator),
        },
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
        durableObjects: {
          QUIET: { className: 'QuietStaging', useSQLite: true },
        },
        modules: true,
        name: config.name,
        outboundService(request) {
          assert.ok(
            request.url === issuerKeys &&
              request.method === 'GET' &&
              !request.headers.has('authorization')
          );
          return auth.request(new Request(issuerKeys));
        },
        script,
      },
    ],
  });
  options.cf = false;
  const local = new Miniflare(options);
  let contractHash;
  let requests = 0;
  let bodyBytes = 0;
  const request = async (input) => {
    const url = new URL(input.url);
    assert.equal(url.origin, new URL(resource).origin);
    // Bun fetch ignores Miniflare's undici dispatcher. Use its loopback listener
    // and preserve the original HTTPS URL, including the exact MCP audience.
    const address = await local.ready;
    assert.equal(address.hostname, '127.0.0.1');
    const headers = new Headers(input.headers);
    headers.set('host', url.host);
    headers.set('MF-Original-URL', url.href);
    // Resolve only the path. A double slash is not a new network authority.
    const endpoint = new URL(address);
    endpoint.pathname = url.pathname;
    endpoint.search = url.search;
    assert.equal(endpoint.origin, address.origin);
    const body = input.body ? await input.arrayBuffer() : undefined;
    requests += 1;
    bodyBytes += body?.byteLength ?? 0;
    const response = await transport(endpoint, {
      body,
      headers,
      method: input.method,
      redirect: 'error',
      signal: input.signal,
    });
    if (url.href === resource && input.method === 'POST' && response.ok) {
      const hash = response.headers.get('x-dispatch-contract-sha256');
      assert.match(hash, /^[0-9a-f]{64}$/);
      contractHash ??= hash;
      assert.equal(hash, contractHash);
    }
    return response;
  };
  try {
    await initializeFixture(request, resource, operator);
  } catch (error) {
    await local.dispose();
    throw error;
  }
  let station;
  let snapshot;
  const write = async (path, method, bearer, data, extra = {}) => {
    const init = {
      body: JSON.stringify(data),
      headers: {
        ...extra,
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
      },
      method,
    };
    const response = await request(new Request(new URL(path, resource), init));
    await response.body?.cancel();
    assert.equal(response.status, 200, path);
  };
  return {
    async close() {
      try {
        await station?.stop();
      } finally {
        await local.dispose();
      }
    },
    contractHash: () => contractHash,
    enroll: (grants) =>
      write(
        '/operator/grants',
        'PUT',
        operator,
        grants.map((grant) => ({
          ...scope,
          active: true,
          tenantId: host.tenantId,
          ...grant,
        }))
      ),
    async measure(client, tool) {
      const start = requests;
      const bytes = bodyBytes;
      await station.measure(client, tool);
      return {
        httpRequests: requests - start,
        requestBodyBytes: bodyBytes - bytes,
      };
    },
    async publish(sequence = 1) {
      assert.ok(exclusive);
      snapshot = {
        ...host,
        entries: [
          { ...entry(originId), bindingGeneration: sequence },
          entry('recipient'),
        ],
        generatedAt: Date.now(),
        sequence,
      };
      const publish = (headers) =>
        write('/hosts/fixture/directory', 'POST', token, snapshot, headers);
      if (station) {
        await publish(station.headers());
      } else {
        station = await startProofStation(
          await local.ready,
          token,
          publish,
          (path, init) => request(new Request(new URL(path, resource), init))
        );
        await station.checkOccupied();
      }
    },
    request,
    async status() {
      const url = new URL('/operator/status', resource);
      const response = await request(
        new Request(url, { headers: { authorization: `Bearer ${operator}` } })
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    },
  };
};
