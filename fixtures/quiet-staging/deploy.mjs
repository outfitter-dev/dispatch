import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { digest, invocation } from './operator.mjs';
import { smoke } from './proof/smoke.mjs';
import { stagingAccount } from './staging-account.js';
import { recordUpload } from './staging-upload.js';

const fixture = (name) => fileURLToPath(new URL(name, import.meta.url));
const reviewed = z.strictObject({
  compatibility_date: z.literal('2026-12-06'),
  compatibility_flags: z.tuple([
    z.literal('nodejs_compat'),
    z.literal('fetch_redirect_error'),
  ]),
  durable_objects: z.strictObject({
    bindings: z.tuple([
      z.strictObject({
        class_name: z.literal('QuietStaging'),
        name: z.literal('QUIET'),
      }),
    ]),
  }),
  main: z.literal('worker.mjs'),
  migrations: z.tuple([
    z.strictObject({
      new_sqlite_classes: z.tuple([z.literal('QuietStaging')]),
      tag: z.literal('v1'),
    }),
  ]),
  name: z.literal('dispatch-quiet-staging-fixture'),
  preview_urls: z.literal(false),
  workers_dev: z.literal(true),
});

// Use an isolated config directory. Never import shell credentials, .env,
// Wrangler login state, or account defaults into a dry run.
const deploy = async (dir) => {
  const { plan, apply, confirm, receiptPath } = invocation('deploy');
  const template = reviewed.parse(
    Bun.JSONC.parse(readFileSync(fixture('wrangler.jsonc'), 'utf-8'))
  );
  const config = { ...template, account_id: plan.accountId, name: plan.name };
  const output = join(dir, 'output.jsonl');
  const bundle = join(dir, 'dist', 'worker.js');
  writeFileSync(join(dir, 'bindings.json'), JSON.stringify(plan.bindings), {
    mode: 0o600,
  });
  const run = (main, token) => {
    writeFileSync(
      join(dir, 'wrangler.json'),
      JSON.stringify({ ...config, main })
    );
    const result = spawnSync(
      'node',
      [
        fixture('proof/node_modules/wrangler/bin/wrangler.js'),
        'deploy',
        '--config',
        'wrangler.json',
        '--strict',
        '--secrets-file',
        'bindings.json',
        ...(token
          ? ['--no-bundle']
          : ['--dry-run', '--minify', '--outdir', 'dist']),
      ],
      {
        cwd: dir,
        encoding: 'utf-8',
        env: {
          CI: 'true',
          HOME: dir,
          PATH: process.env.PATH,
          WRANGLER_HIDE_BANNER: 'true',
          WRANGLER_NO_SKILLS_UPDATE_PROMPTS: 'true',
          WRANGLER_SEND_METRICS: 'false',
          XDG_CONFIG_HOME: dir,
          ...(token
            ? { CLOUDFLARE_API_TOKEN: token, WRANGLER_OUTPUT_FILE_PATH: output }
            : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    if (result.status !== 0) {
      if (!receiptPath) {
        console.error(result.stderr);
      }
      throw new Error('Wrangler did not complete');
    }
  };
  run(fixture(template.main));
  const script = readFileSync(bundle, 'utf-8');
  await smoke(config, plan.bindings, script);
  const token = confirm([config, digest(script)]);
  if (!apply) {
    return;
  }
  const account = stagingAccount(plan, token, fetch);
  await account.requireFresh();
  await recordUpload(
    receiptPath,
    plan.name,
    digest(plan),
    () => {
      run(bundle, token);
      const entries = readFileSync(output, 'utf-8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      return entries.find((row) => row.type === 'deploy' && row.version === 1);
    },
    account.identify
  );
  console.log(
    'Verified new Worker and SQLite namespace. Private receipt saved beside plan.'
  );
};

const directory = mkdtempSync(join(tmpdir(), 'dispatch-quiet-'));
try {
  await deploy(directory);
} catch {
  console.error(
    'Deployment stopped. Check the private plan and locked dependencies. Reconcile any attempted upload before retrying.'
  );
  process.exitCode = 1;
} finally {
  rmSync(directory, { force: true, recursive: true });
}
