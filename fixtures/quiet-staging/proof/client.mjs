import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { auth, extractResourceMetadataUrl } from '@modelcontextprotocol/client';

const callback = 'https://claude.ai/api/mcp/auth_callback';

export const authorizeClient = async (issuer, worker, resource, scopes) => {
  const challenge = await worker.request(new Request(resource));
  assert.equal(challenge.status, 401);
  const resourceMetadataUrl = extractResourceMetadataUrl(challenge);
  assert.ok(resourceMetadataUrl);
  await challenge.body?.cancel();

  const state = {};
  const oauth = {
    clientInformation: () => state.client,
    clientMetadata: {
      client_name: 'Synthetic Claude connector',
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [callback],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    codeVerifier: () => state.verifier,
    discoveryState: () => state.discovery,
    redirectToAuthorization(url) {
      state.url = url;
    },
    redirectUrl: callback,
    saveClientInformation(client) {
      state.client = client;
    },
    saveCodeVerifier(verifier) {
      state.verifier = verifier;
    },
    saveDiscoveryState(discovery) {
      state.discovery = discovery;
    },
    saveTokens(tokens) {
      state.tokens = tokens;
    },
    state: randomUUID,
    tokens: () => state.tokens,
  };
  const fetchFn = (url, init) => {
    const request = new Request(url, init);
    if (new URL(request.url).origin === new URL(resource).origin) {
      return worker.request(request);
    }
    if (request.url.endsWith('/token')) {
      assert.ok(
        request.headers
          .get('content-type')
          ?.startsWith('application/x-www-form-urlencoded')
      );
    }
    return issuer.request(request);
  };
  const authorize = (params) =>
    auth(oauth, {
      fetchFn,
      resourceMetadataUrl,
      serverUrl: resource,
      ...params,
    });

  assert.equal(await authorize(), 'REDIRECT');
  const { authorizationServerMetadata: metadata, resourceMetadata } =
    state.discovery;
  assert.equal(resourceMetadata.resource, resource);
  assert.deepEqual(resourceMetadata.scopes_supported, scopes);
  assert.deepEqual(resourceMetadata.authorization_servers, [issuer.issuer]);
  assert.equal(metadata.issuer, issuer.issuer);
  assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
  assert.ok(metadata.token_endpoint_auth_methods_supported.includes('none'));
  assert.ok(metadata.scopes_supported.includes('offline_access'));
  assert.equal(state.client.token_endpoint_auth_method, 'none');
  assert.ok(!state.client.client_secret);
  const denied = await issuer.consent(state.url, false);
  assert.equal(denied.searchParams.get('error'), 'access_denied');
  assert.ok(!denied.searchParams.has('code'));

  // Use the registered public client for the remaining authorization requests.
  const registered = state.client.client_id;
  assert.equal(await authorize(), 'REDIRECT');
  assert.equal(state.url.searchParams.get('client_id'), registered);
  const rejected = await issuer.consent(state.url);
  const wrongVerifier = await fetchFn(metadata.token_endpoint, {
    body: new URLSearchParams({
      client_id: registered,
      code: rejected.searchParams.get('code'),
      code_verifier: 'incorrect'.repeat(8),
      grant_type: 'authorization_code',
      redirect_uri: callback,
      resource,
    }),
    method: 'POST',
  });
  assert.equal(wrongVerifier.status, 400);
  const invalid = await wrongVerifier.json();
  assert.equal(invalid.error, 'invalid_grant');

  assert.equal(await authorize(), 'REDIRECT');
  const params = state.url.searchParams;
  assert.equal(params.get('client_id'), registered);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('resource'), resource);
  assert.ok(params.get('state'));
  assert.deepEqual(
    new Set(params.get('scope').split(' ')),
    new Set([...scopes, 'offline_access'])
  );
  const approved = await issuer.consent(state.url);
  const code = approved.searchParams.get('code');
  assert.ok(code);
  assert.equal(
    await authorize({
      authorizationCode: code,
      iss: approved.searchParams.get('iss'),
    }),
    'AUTHORIZED'
  );
  const initial = state.tokens;
  assert.ok(initial.refresh_token && initial.access_token);
  assert.equal(initial.expires_in, 900);

  const refresh = async () => {
    assert.equal(await authorize(), 'AUTHORIZED');
    const next = state.tokens;
    assert.ok(
      next.refresh_token && next.refresh_token !== initial.refresh_token
    );
    assert.ok(next.access_token && next.access_token !== initial.access_token);
    return next.access_token;
  };

  const replay = async () => {
    for (const token of [initial.refresh_token, state.tokens.refresh_token]) {
      const result = await fetchFn(metadata.token_endpoint, {
        body: new URLSearchParams({
          client_id: state.client.client_id,
          grant_type: 'refresh_token',
          refresh_token: token,
          resource,
        }),
        method: 'POST',
      });
      assert.equal(result.status, 400);
      const error = await result.json();
      assert.equal(error.error, 'invalid_grant');
    }
  };
  return {
    access: initial.access_token,
    grant: { clientId: state.client.client_id, scopes, ...issuer.enrollment() },
    refresh,
    replay,
  };
};
