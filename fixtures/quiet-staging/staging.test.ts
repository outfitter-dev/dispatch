import { describe, expect, test } from 'bun:test';

import {
  createPlan,
  parseInvocation,
  pinDeployment,
  verifyDetached,
} from './staging.js';

const input = {
  accountId: '1'.repeat(32),
  authOrigin: 'https://issuer.example.test',
  name: 'dispatch-quiet-0123456789abcdef',
  operatorHash: 'a'.repeat(64),
  subdomain: 'example',
};
const deployment = {
  version_id: 'version',
  worker_name: input.name,
  worker_tag: null,
};
const namespace = {
  class: 'QuietStaging',
  id: 'namespace',
  script: input.name,
  use_sqlite: true,
};
const identity = {
  namespaces: [namespace],
  tag: 'tag',
  versions: [{ percentage: 100, version_id: 'version' }],
};

describe('one disposable staging target', () => {
  test('dry by default, no implicit approval or credentials', () => {
    expect(parseInvocation([])).toEqual({ apply: false, file: undefined });
    expect(parseInvocation(['/tmp/private.json'])).toEqual({
      apply: false,
      file: '/tmp/private.json',
    });
    for (const args of [
      ['--apply'],
      ['--force'],
      ['--apply', 'relative'],
      ['--apply', '/tmp/x', 'yes'],
    ]) {
      expect(() => parseInvocation(args)).toThrow();
    }
  });

  test('a sign-in plan starts without hosts, grants or message scopes', () => {
    const { bindings } = createPlan(input);
    expect(bindings.MCP_AUDIENCE).toBe(
      'https://dispatch-quiet-0123456789abcdef.example.workers.dev/mcp'
    );
    expect(bindings.AUTH_JWKS_URL).toBe(
      'https://issuer.example.test/api/auth/jwks'
    );
    expect(bindings.GRANTS_JSON).toBe('[]');
    expect(bindings.DIRECTORY_AUTHORITIES_JSON).toBe('[]');
    expect(bindings.HOST_CREDENTIALS_JSON).toBe('[]');
    expect(bindings).not.toHaveProperty('CONNECTOR_ACCESS');
    for (const change of [
      { accountId: 'auto' },
      { name: 'dispatch' },
      { name: `${input.name}/v1` },
      { authOrigin: 'https://user@example.test' },
      { authOrigin: 'https://issuer.example.test/path' },
      { subdomain: 'staging.example' },
      { authOrigin: 'http://issuer.example.test' },
      { operatorHash: 'raw-token' },
      { CONNECTOR_ACCESS: 'exclusive' },
      { routes: [] },
    ]) {
      expect(() => createPlan({ ...input, ...change })).toThrow();
    }
  });

  test('only an attested exclusive station can enable correspondence', () => {
    const station = {
      actorId: 'actor',
      conversationId: 'origin',
      expiresAt: Date.now() + 60_000,
      grantId: 'grant',
      hostId: 'test-host',
      incarnation: 'one',
      operatorReference: 'exclusive-attestation',
      tenantId: 'test',
      tokenHash: 'b'.repeat(64),
    };
    const { bindings } = createPlan({ ...input, station });
    expect(bindings.CONNECTOR_ACCESS).toBe('exclusive');
    expect(JSON.parse(bindings.HOST_CREDENTIALS_JSON)[0].host.incarnation).toBe(
      'one'
    );
    expect(
      JSON.parse(bindings.DIRECTORY_AUTHORITIES_JSON)[0].dedicatedSessions[0]
        .conversationId
    ).toBe('origin');
    for (const change of [
      { operatorReference: '' },
      { tokenHash: input.operatorHash },
      { hostId: '../bad' },
      { incarnation: 'one ' },
      { grantId: ' grant' },
      { expiresAt: 1 },
    ]) {
      expect(() =>
        createPlan({ ...input, station: { ...station, ...change } })
      ).toThrow();
    }
  });

  test('only teardown reconstructs the exact prior station plan for the saved receipt', () => {
    const station = {
      actorId: 'actor',
      conversationId: 'origin',
      expiresAt: 1,
      grantId: 'grant',
      hostId: 'lab',
      incarnation: 'one',
      operatorReference: 'owner',
      tenantId: 'tenant',
      tokenHash: 'b'.repeat(64),
    };
    const old = {
      ...input,
      station: {
        ...station,
        actorId: ' actor',
        grantId: ' grant ',
        incarnation: 'one ',
      },
    };
    expect(createPlan(old, 'teardown')).toEqual(
      createPlan({ ...input, station }, 'teardown')
    );
    expect(() =>
      createPlan(
        { ...old, station: { ...old.station, expiresAt: Date.now() + 60_000 } },
        'deploy'
      )
    ).toThrow();
    for (const change of [
      { tenantId: ' ' },
      { hostId: 'lab ' },
      { tokenHash: input.operatorHash },
      { extra: 'unexpected' },
    ]) {
      expect(() =>
        createPlan(
          { ...old, station: { ...old.station, ...change } },
          'teardown'
        )
      ).toThrow();
    }
  });

  test('pin both Wrangler output and Cloudflare ownership, refuse replacements, splits and additional namespaces', () => {
    const pin = pinDeployment(input.name, deployment, identity);
    expect(pin.namespaceId).toBe(namespace.id);
    expect(() => pinDeployment('another', deployment, identity)).toThrow();
    expect(() => pinDeployment(input.name, pin, identity)).toThrow();
    expect(() =>
      pinDeployment(
        input.name,
        pin,
        { ...identity, tag: 'other' },
        pin.namespaceId
      )
    ).toThrow();
    expect(pinDeployment(input.name, pin, identity, pin.namespaceId)).toEqual(
      pin
    );
    const foreign = { ...namespace, script: 'other' };
    for (const drift of [
      { tag: '' },
      { versions: [] },
      { versions: [{ percentage: 100, version_id: 'other' }] },
      { versions: [{ percentage: 95, version_id: 'version' }] },
      { namespaces: [foreign] },
      { namespaces: [namespace, namespace] },
      { namespaces: [{ ...namespace, use_sqlite: false }] },
      { namespaces: [{ ...namespace, class: 'Other' }] },
      { namespaces: [{ ...namespace, preview: true }] },
    ]) {
      expect(() =>
        pinDeployment(input.name, deployment, { ...identity, ...drift })
      ).toThrow();
    }
    expect(() =>
      pinDeployment(
        input.name,
        pin,
        { ...identity, namespaces: [{ ...namespace, id: 'other' }] },
        pin.namespaceId
      )
    ).toThrow();
  });

  test('teardown refuses incoming bindings, tails, external DO references and missing evidence', () => {
    const refs = {
      dispatch_outbounds: [],
      durable_objects: [{ service: input.name }],
      services: { incoming: [], pages_function: false },
    };
    expect(() => verifyDetached(input.name, refs, [])).not.toThrow();
    expect(() => verifyDetached(input.name, {}, [])).not.toThrow();
    const own = {
      durable_object_namespace_id: 'namespace',
      durable_object_namespace_name: 'self',
      environment: 'production',
      name: 'QUIET',
      service: input.name,
    };
    expect(() =>
      verifyDetached(
        input.name,
        { durable_objects: [own], services: { incoming: [], outgoing: [] } },
        [],
        'namespace'
      )
    ).not.toThrow();
    for (const bad of [
      { ...own, environment: 'other' },
      { ...own, name: 'other' },
      { ...own, durable_object_namespace_id: 'other' },
    ]) {
      expect(() =>
        verifyDetached(input.name, { durable_objects: [bad] }, [], 'namespace')
      ).toThrow();
    }
    expect(() => verifyDetached(input.name, { services: {} }, [])).toThrow();
    for (const drift of [
      { services: { incoming: [{}] } },
      { services: { incoming: [], pages_function: true } },
      { dispatch_outbounds: [{}] },
      { durable_objects: [{ service: 'other' }] },
    ]) {
      expect(() =>
        verifyDetached(input.name, { ...refs, ...drift }, [])
      ).toThrow();
    }
    expect(() => verifyDetached(input.name, refs, [{}])).toThrow();
    expect(() => verifyDetached(input.name, null, [])).toThrow();
  });
});
