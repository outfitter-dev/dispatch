import { z } from 'zod';

import { pinDeployment, verifyDetached } from './staging.js';
import type { createPlan } from './staging.js';

type Target = Pick<
  ReturnType<typeof createPlan>,
  'accountId' | 'name' | 'subdomain'
>;
type Transport = (url: string, init: RequestInit) => Promise<Response>;
const envelope = z.object({
  result: z.unknown(),
  result_info: z.unknown().optional(),
  success: z.literal(true),
});
const missing = z.object({
  errors: z.tuple([
    z.object({ code: z.union([z.literal(10_007), z.literal(10_090)]) }),
  ]),
  success: z.literal(false),
});
const service = z.object({
  default_environment: z.object({
    environment: z.literal('production'),
    script: z.object({ tag: z.string() }),
  }),
  environments: z.tuple([z.object({ environment: z.literal('production') })]),
});
const deployment = z.object({
  deployments: z.array(z.object({ versions: z.unknown() })),
});
const pagination = z.object({
  count: z.number().int().nonnegative().optional(),
  page: z.number().int().positive(),
  per_page: z.number().int().positive(),
  total_count: z.number().int().nonnegative(),
  total_pages: z.number().int().nonnegative().optional(),
});

const coversPage = (
  info: z.infer<typeof pagination>,
  count: number,
  pages: number
) =>
  (info.count === undefined || info.count === count) &&
  (info.total_pages === undefined ||
    info.total_pages === pages ||
    (info.total_count === 0 && info.total_pages === 1));

// No account discovery, redirects, automatic retries or force-delete fallback.
export const stagingAccount = (
  { accountId, name, subdomain }: Target,
  token: string,
  request: Transport
) => {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/`;
  const worker = `services/${name}`;
  const call = async (path: string, method = 'GET') => {
    const response = await request(base + path, {
      headers: { authorization: `Bearer ${token}` },
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (method === 'DELETE' && response.status === 204) {
      return;
    }
    const body: unknown = await response.json();
    if (
      path === worker &&
      response.status === 404 &&
      missing.safeParse(body).success
    ) {
      return;
    }
    if (!response.ok) {
      throw new Error(`Cloudflare request refused (${response.status})`);
    }
    return envelope.parse(body);
  };

  const namespaces = async (expected?: string) => {
    const owned: unknown[] = [];
    const ids = new Set<string>();
    let total: number | undefined;
    let size: number | undefined;
    for (let page = 1; ; page += 1) {
      const data = await call(
        `durable_objects/namespaces?per_page=1000&page=${page}`
      );
      const rows = z
        .array(z.looseObject({ id: z.string(), script: z.string().optional() }))
        .parse(data?.result);
      // An empty first page may omit pagination. Never infer completeness
      // from missing metadata on a non-empty page or after a partial scan.
      if (page === 1 && rows.length === 0 && data?.result_info === undefined) {
        return owned;
      }
      const info = pagination.parse(data?.result_info);
      total ??= info.total_count;
      size ??= info.per_page;
      const pages = Math.ceil(total / size);
      const expectedRows = Math.min(size, total - ids.size);
      if (
        info.page !== page ||
        total !== info.total_count ||
        info.per_page !== size ||
        rows.length !== expectedRows ||
        !coversPage(info, expectedRows, pages)
      ) {
        throw new Error('Incomplete namespace inventory');
      }
      for (const row of rows) {
        if (ids.has(row.id)) {
          throw new Error('Duplicate namespace');
        }
        ids.add(row.id);
      }
      owned.push(
        ...rows.filter((row) => row.script === name || row.id === expected)
      );
      if (page >= pages) {
        if (ids.size !== total) {
          throw new Error('Namespace inventory changed');
        }
        return owned;
      }
    }
  };
  const checkDomain = async () => {
    const domain = await call('subdomain');
    z.object({ subdomain: z.literal(subdomain) }).parse(domain?.result);
  };
  const requireFresh = async (prior?: string) => {
    await checkDomain();
    const exists = await call(worker);
    const owned = await namespaces(prior);
    if (exists || owned.length !== 0) {
      throw new Error('Worker or namespace still exists');
    }
  };
  // An inactive upload can coexist with a deployment serving 100% of traffic.
  // A first deployment owns only version one. Never filter to deployable versions.
  const checkVersions = async (version: string) => {
    const path = `scripts/${name}/versions?per_page=2&page=`;
    const first = await call(`${path}1`);
    z.object({
      items: z.tuple([
        z.object({ id: z.literal(version), number: z.literal(1) }),
      ]),
    }).parse(first?.result);
    if (first?.result_info !== undefined) {
      pagination
        .extend({
          count: z.literal(1).optional(),
          page: z.literal(1),
          total_count: z.literal(1),
          total_pages: z.literal(1).optional(),
        })
        .parse(first.result_info);
      return;
    }
    // The list endpoint can omit the page count. Require an empty next page.
    const second = await call(`${path}2`);
    z.object({ items: z.array(z.never()) }).parse(second?.result);
    if (second?.result_info !== undefined) {
      throw new Error('Inconsistent version inventory');
    }
  };
  const identify = async (output: unknown, expected?: string) => {
    const current = await call(worker);
    const { tag } = service.parse(current?.result).default_environment.script;
    const active = await call(`scripts/${name}/deployments`);
    const { deployments } = deployment.parse(active?.result);
    const pin = pinDeployment(
      name,
      output,
      {
        namespaces: await namespaces(expected),
        tag,
        versions: deployments[0]?.versions,
      },
      expected
    );
    await checkVersions(pin.version_id);
    return pin;
  };
  // Triggers can change without creating a Worker version.
  const checkTriggers = async () => {
    const routes = await call(
      `${worker}/environments/production/routes?show_zonename=true`
    );
    const domains = await call(
      `domains/records?service=${name}&environment=production`
    );
    const cron = await call(`scripts/${name}/schedules`);
    const endpoint = await call(`scripts/${name}/subdomain`);
    const empty = z.array(z.never());
    empty.parse(routes?.result);
    empty.parse(domains?.result);
    z.object({ schedules: empty }).parse(cron?.result);
    z.object({
      enabled: z.literal(true),
      previews_enabled: z.literal(false),
    }).parse(endpoint?.result);
  };
  const teardown = async (receipt: ReturnType<typeof pinDeployment>) => {
    if (!receipt.namespaceId || !receipt.worker_tag) {
      throw new Error('Missing ownership receipt');
    }
    await checkDomain();
    await checkTriggers();
    const refs = await call(`scripts/${name}/references`);
    const tails = await call(`tails/by-consumer/${name}`);
    verifyDetached(name, refs?.result, tails?.result, receipt.namespaceId);
    await identify(receipt, receipt.namespaceId);
    // Wrangler delete may also remove legacy Workers Sites KV namespaces.
    await call(`${worker}?force=false`, 'DELETE');
    await requireFresh(receipt.namespaceId);
  };
  return { identify, requireFresh, teardown };
};
