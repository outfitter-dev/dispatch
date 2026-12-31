import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { hostedIdentifierSchema } from '../../src/hosted/host-auth.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

const target = (identifier: z.ZodString) =>
  z.strictObject({
    accountId: z.string().regex(/^[a-f0-9]{32}$/),
    authOrigin: z.url().refine((value) => {
      const url = new URL(value);
      return url.origin === value && url.protocol === 'https:';
    }),
    name: z.string().regex(/^dispatch-quiet-[a-f0-9]{16}$/),
    operatorHash: hash,
    station: z
      .strictObject({
        actorId: identifier,
        conversationId: identifier,
        expiresAt: z.number().int().positive(),
        grantId: identifier,
        hostId: label,
        incarnation: identifier,
        operatorReference: identifier,
        tenantId: identifier,
        tokenHash: hash,
      })
      .optional(),
    subdomain: label,
  });

const deployment = target(hostedIdentifierSchema);
// Historical plans trimmed just these station fields before hashing the
// deployment. Reconstruct the same bytes only for receipt-verified removal.
const removal = target(z.string().trim().min(1).max(256));
export const createPlan = (
  input: unknown,
  action: 'deploy' | 'teardown' = 'deploy'
) => {
  const teardown = action === 'teardown';
  const result = (teardown ? removal : deployment).safeParse(input);
  if (!result.success) {
    throw new Error('Invalid staging target');
  }
  const { accountId, authOrigin, name, operatorHash, station, subdomain } =
    result.data;
  const issuer = `${authOrigin}/api/auth`;
  const resource = `https://${name}.${subdomain}.workers.dev/mcp`;
  const bindings = {
    AUTH_ISSUER: issuer,
    AUTH_JWKS_URL: `${issuer}/jwks`,
    DIRECTORY_AUTHORITIES_JSON: '[]',
    GRANTS_JSON: '[]',
    HOST_CREDENTIALS_JSON: '[]',
    MCP_AUDIENCE: resource,
    OPERATOR_TOKEN_HASH: operatorHash,
    ...(station ? { CONNECTOR_ACCESS: 'exclusive' } : {}),
  };
  if (station) {
    const {
      actorId,
      conversationId,
      expiresAt,
      grantId,
      hostId,
      incarnation,
      operatorReference,
      tenantId,
      tokenHash,
    } = station;
    if ((!teardown && expiresAt <= Date.now()) || operatorHash === tokenHash) {
      throw new Error('Expected a distinct unexpired station credential');
    }
    const host = { hostId, incarnation, tenantId };
    const grant = { actorId, grantId };
    bindings.HOST_CREDENTIALS_JSON = JSON.stringify([
      { expiresAt, host, tokenHash },
    ]);
    bindings.DIRECTORY_AUTHORITIES_JSON = JSON.stringify([
      {
        ...host,
        dedicatedSessions: [{ ...grant, conversationId, operatorReference }],
        grants: [grant],
      },
    ]);
  }
  return { accountId, bindings, name, subdomain };
};

export const parseInvocation = (args: string[]) => {
  const [first, file, confirmation] = args;
  if (args.length === 0 || (args.length === 1 && first && isAbsolute(first))) {
    return { apply: false as const, file: first };
  }
  if (
    args.length === 3 &&
    first === '--apply' &&
    file &&
    isAbsolute(file) &&
    confirmation &&
    /^(deploy|teardown):[a-f0-9]{64}$/.test(confirmation)
  ) {
    return { apply: true as const, confirmation, file };
  }
  throw new Error(
    'Expected no arguments, an absolute plan path, or --apply PATH ACTION:DIGEST'
  );
};

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const uploaded = z.object({
  version_id: id,
  worker_name: id,
  worker_tag: id.nullable(),
});
const current = z.object({
  namespaces: z
    .array(
      z.object({
        class: z.literal('QuietStaging'),
        dispatch_namespace: z.never().optional(),
        id,
        preview: z.never().optional(),
        script: id,
        use_sqlite: z.literal(true),
      })
    )
    .length(1),
  tag: id,
  versions: z
    .array(z.object({ percentage: z.literal(100), version_id: id }))
    .length(1),
});

export const pinDeployment = (
  name: string,
  output: unknown,
  identity: unknown,
  expectedNamespace?: string
) => {
  const upload = uploaded.parse(output);
  const { tag, versions, namespaces } = current.parse(identity);
  const [namespace] = namespaces;
  // On a first deploy Wrangler reports the pre-upload tag as null. Pin the
  // service tag only after the newly uploaded version is serving all traffic.
  if (
    !namespace ||
    name !== upload.worker_name ||
    name !== namespace.script ||
    upload.worker_tag !== (expectedNamespace === undefined ? null : tag) ||
    versions[0]?.version_id !== upload.version_id ||
    (expectedNamespace !== undefined && namespace.id !== expectedNamespace)
  ) {
    throw new Error('Staging deployment does not match receipt');
  }
  return {
    namespaceId: namespace.id,
    version_id: upload.version_id,
    worker_name: name,
    worker_tag: tag,
  };
};

export const verifyDetached = (
  name: string,
  references: unknown,
  producers: unknown,
  namespace?: string
) => {
  z.strictObject({
    dispatch_outbounds: z.array(z.never()).optional(),
    durable_objects: z
      .array(
        z.strictObject({
          durable_object_namespace_id: (namespace
            ? z.literal(namespace)
            : z.never()
          ).optional(),
          durable_object_namespace_name: z.string().optional(),
          environment: z.literal('production').optional(),
          name: z.literal('QUIET').optional(),
          service: z.literal(name),
        })
      )
      .optional(),
    services: z
      .strictObject({
        incoming: z.array(z.never()),
        outgoing: z.array(z.never()).optional(),
        pages_function: z.literal(false).optional(),
      })
      .optional(),
  }).parse(references);
  z.array(z.never()).parse(producers);
};
