import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordUpload } from './staging-upload.js';
import { stagingAccount } from './staging-account.js';

const plan = {
  accountId: '1'.repeat(32),
  name: 'dispatch-quiet-0123456789abcdef',
  subdomain: 'example',
};
const receipt = {
  namespaceId: 'n',
  version_id: 'v',
  worker_name: plan.name,
  worker_tag: 't',
};

const ok = (result: unknown, result_info?: unknown) =>
  Response.json({ result, result_info, success: true });

const namespacePage = (url: string, deleted: boolean, drift: string) => {
  const page = Number(new URL(url).searchParams.get('page'));
  if (
    drift.startsWith('fresh-empty-') ||
    (deleted && drift === 'post-empty-2')
  ) {
    return ok([], {
      page,
      per_page: 1000,
      total_count: 0,
      total_pages: Number(drift.at(-1)),
    });
  }
  if (drift === 'empty' && deleted) {
    return ok([]);
  }
  if (drift === 'missing-info') {
    return ok([{ id: 'n', script: plan.name }]);
  }
  const clear = drift === 'missing' || (deleted && drift !== 'leftover');
  const list = clear
    ? []
    : [
        {
          class: 'QuietStaging',
          id: drift === 'duplicate-page' ? 'other' : 'n',
          script: plan.name,
          use_sqlite: true,
        },
      ];
  return ok(page === 1 ? [{ id: 'other', script: 'unrelated' }] : list, {
    count: drift === 'page-count' ? 2 : 1,
    page,
    per_page: drift === 'page-size' && page === 2 ? 2 : 1,
    total_count:
      1 + list.length + (page === 1 && drift === 'changed-count' ? 1 : 0),
    ...(drift === 'no-pages' ? {} : { total_pages: 1 + list.length }),
  });
};

const triggerResponse = (path: string, drift: string) => {
  if (path.includes('/routes?')) {
    return ok(drift === 'route' ? [{}] : []);
  }
  if (path.startsWith('domains/records?')) {
    return ok(drift === 'domain' ? [{}] : []);
  }
  if (path.endsWith('/schedules')) {
    return ok({ schedules: drift === 'cron' ? [{}] : [] });
  }
  if (path.endsWith('/subdomain')) {
    return ok({ enabled: true, previews_enabled: drift === 'preview' });
  }
  return null;
};

const serviceResponse = (deleted: boolean, drift: string) => {
  if (
    deleted ||
    drift.startsWith('fresh-empty-') ||
    ['missing', 'forbidden', 'unknown'].includes(drift)
  ) {
    return Response.json(
      {
        errors: [{ code: drift === 'unknown' ? 7003 : 10_090 }],
        success: false,
      },
      { status: drift === 'forbidden' ? 403 : 404 }
    );
  }
  return ok({
    default_environment: {
      environment: drift === 'other-default' ? 'other' : 'production',
      script: { tag: drift === 'replaced' ? 'other' : 't' },
    },
    environments:
      drift === 'absent-environments'
        ? undefined
        : [
            { environment: 'production' },
            ...(drift === 'second-environment'
              ? [{ environment: 'other' }]
              : []),
          ],
  });
};

const versionResponse = (url: string, drift: string) => {
  const params = new URL(url).searchParams;
  expect(params.has('deployable')).toBe(false);
  const page = Number(params.get('page'));
  const owned = {
    id: drift === 'version-drift' ? 'other' : 'v',
    number: drift === 'newer-version' ? 2 : 1,
  };
  const extra = { id: 'other', number: 2 };
  const items = page === 1 ? [owned] : [];
  if (
    (drift === 'inactive' && page === 1) ||
    (drift === 'hidden-page' && page === 2)
  ) {
    items.push(extra);
  }
  if (drift === 'complete-info') {
    return ok({ items }, { page, per_page: 2, total_count: 1, total_pages: 1 });
  }
  if (drift === 'unreadable-page' && page === 2) {
    return new Response(null, { status: 403 });
  }
  return ok(
    { items },
    drift === 'version-count'
      ? { page, per_page: 2, total_count: 2 }
      : undefined
  );
};

const simulate = (drift = '') => {
  let deleted = false;
  const requests: string[] = [];
  const respond = (url: string, init: RequestInit) => {
    const root = `https://api.cloudflare.com/client/v4/accounts/${plan.accountId}/workers/`;
    expect(url.startsWith(root)).toBe(true);
    expect(init.redirect).toBe('error');
    const path = url.slice(root.length);
    requests.push(`${init.method} ${path}`);
    if (init.method === 'DELETE') {
      expect(path).toBe(`services/${plan.name}?force=false`);
      deleted = true;
      return ok(null);
    }
    if (path === 'subdomain') {
      return ok({
        subdomain: drift === 'subdomain' ? 'other' : plan.subdomain,
      });
    }
    const trigger = triggerResponse(path, drift);
    if (trigger) {
      return trigger;
    }
    if (path.startsWith('services/')) {
      return serviceResponse(deleted, drift);
    }
    if (path.includes('/versions?')) {
      return versionResponse(url, drift);
    }
    if (path.includes('/deployments')) {
      return ok({
        deployments: [{ versions: [{ percentage: 100, version_id: 'v' }] }],
      });
    }
    if (path.includes('/references')) {
      return ok({
        services: {
          incoming: drift === 'used' ? [{}] : [],
          ...(drift === 'unknown-service' ? { new_dependency: [{}] } : {}),
        },
        ...(drift === 'unknown-binding' ? { new_dependency: [{}] } : {}),
      });
    }
    if (path.startsWith('tails/')) {
      return ok([]);
    }
    if (path.startsWith('durable_objects/namespaces')) {
      return namespacePage(url, deleted, drift);
    }
    throw new Error('Unexpected API call');
  };
  const api = stagingAccount(plan, 'test', (url, init) =>
    Promise.resolve(respond(url, init))
  );
  return { api, requests };
};
test('preflight requires the intended subdomain and a specific missing-service response', async () => {
  await simulate('missing').api.requireFresh();
  for (const condition of ['', 'forbidden', 'unknown', 'subdomain']) {
    await expect(simulate(condition).api.requireFresh()).rejects.toThrow();
  }
});
test('an empty namespace list cannot contradict pagination before upload or after cleanup', async () => {
  await simulate('fresh-empty-0').api.requireFresh();
  await simulate('fresh-empty-1').api.requireFresh();
  await expect(simulate('fresh-empty-2').api.requireFresh()).rejects.toThrow();
  await expect(
    simulate('post-empty-2').api.teardown(receipt)
  ).rejects.toThrow();
});

test('teardown must verify the receipt, dependencies and post-delete absence on every page', async () => {
  const complete = simulate('complete-info');
  await complete.api.teardown(receipt);
  expect(
    complete.requests.filter((r) => r.includes('/versions?'))
  ).toHaveLength(1);
  await simulate('empty').api.teardown(receipt);
  await simulate('no-pages').api.teardown(receipt);
  const approved = simulate();
  await approved.api.teardown(receipt);
  expect(approved.requests.filter((r) => r.startsWith('DELETE'))).toHaveLength(
    1
  );
  for (const condition of [
    'route',
    'domain',
    'cron',
    'preview',
    'missing-info',
    'changed-count',
    'page-size',
    'page-count',
    'duplicate-page',
    'subdomain',
    'replaced',
    'used',
    'unknown',
    'forbidden',
    'missing',
  ]) {
    const changed = simulate(condition);
    await expect(changed.api.teardown(receipt)).rejects.toThrow();
    expect(changed.requests.some((r) => r.startsWith('DELETE'))).toBe(false);
  }
  await expect(simulate('leftover').api.teardown(receipt)).rejects.toThrow();
});

for (const drift of [
  'second-environment',
  'other-default',
  'absent-environments',
  'inactive',
  'newer-version',
  'version-drift',
  'version-count',
  'hidden-page',
  'unknown-binding',
  'unknown-service',
  'unreadable-page',
]) {
  test(`teardown refuses ${drift} before any delete request`, async () => {
    const f = simulate(drift);
    await expect(f.api.teardown(receipt)).rejects.toThrow();
    expect(f.requests.some((r) => r.startsWith('DELETE'))).toBe(false);
  });
}

test('an uncertain upload keeps a private recovery record and cannot run twice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-attempt-'));
  try {
    const path = join(root, 'plan.receipt');
    let uploads = 0;
    const attempt = () =>
      recordUpload(
        path,
        plan.name,
        'plan-hash',
        () => {
          uploads += 1;
          expect(readFileSync(`${path}.attempt`, 'utf-8')).toContain(plan.name);
          return { ...receipt, privateField: 'omit', worker_tag: null };
        },
        () => Promise.reject(new Error('readback unavailable'))
      );
    await expect(attempt()).rejects.toThrow('readback unavailable');
    await expect(attempt()).rejects.toThrow();
    expect(uploads).toBe(1);
    const trail = readFileSync(`${path}.attempt`, 'utf-8');
    expect(trail).toContain(plan.name);
    expect(trail).toContain('"version_id":"v"');
    expect(trail).not.toContain('privateField');
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
