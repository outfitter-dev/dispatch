import { afterEach, expect, test } from 'bun:test';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { discoverHistory, openHistorySource } from '../src/history/sources.js';

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) {
    rmSync(path, { force: true, recursive: true });
  }
});
const uuid = '018f1f04-95d1-7b31-b90f-fdfb913ad911';
const setup = () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-history-sources-'));
  directories.push(home);
  const env = { HOME: home };
  const claude = join(home, '.claude', 'projects', '-work', `${uuid}.jsonl`);
  const codex = join(
    home,
    '.codex',
    'sessions',
    '2026',
    '12',
    '31',
    `rollout-2026-12-31T12-00-00-${uuid}.jsonl`
  );
  const write = (path: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{}\n', { mode: 0o600 });
  };
  return { claude, codex, env, home, write };
};

test('discovers plain local transcripts, archived Codex and Claude subagents', () => {
  const f = setup();
  const archived = join(
    f.home,
    '.codex',
    'archived_sessions',
    `rollout-2026-12-31T12-00-00-${uuid}.jsonl`
  );
  const subagent = join(
    f.home,
    '.claude',
    'projects',
    '-work',
    uuid,
    'subagents',
    'agent-a1b2.jsonl'
  );
  for (const path of [f.claude, f.codex, archived, subagent]) {
    f.write(path);
  }
  const result = discoverHistory(f.env);
  expect(result.incomplete).toBe(false);
  expect(result.sources).toHaveLength(4);
  expect(result.sources.filter((s) => s.provider === 'claude')).toHaveLength(2);
  for (const source of result.sources) {
    closeSync(openHistorySource(f.env, source));
  }
  expect(discoverHistory(f.env, 'claude').sources).toHaveLength(2);
});

test('configured roots replace default homes without falling through', () => {
  const f = setup();
  f.write(f.claude);
  f.write(f.codex);
  const claude = join(
    f.home,
    'profile-claude',
    'projects',
    '-work',
    `${uuid}.jsonl`
  );
  const codex = join(
    f.home,
    'profile-codex',
    'sessions',
    `rollout-2026-12-31T12-00-00-${uuid}.jsonl`
  );
  f.write(claude);
  f.write(codex);
  mkdirSync(join(f.home, 'profile-codex', 'archived_sessions'));
  const env = {
    ...f.env,
    CLAUDE_CONFIG_DIR: join(f.home, 'profile-claude'),
    CODEX_HOME: join(f.home, 'profile-codex'),
  };
  const result = discoverHistory(env);
  expect(result.incomplete).toBe(false);
  expect(result.sources).toHaveLength(2);
  expect(() =>
    openHistorySource(env, { path: f.claude, provider: 'claude' })
  ).toThrow();
  expect(() =>
    openHistorySource(env, { path: f.codex, provider: 'codex' })
  ).toThrow();
  for (const source of result.sources) {
    closeSync(openHistorySource(env, source));
  }
});

test('reports compressed, missing and capped discovery as incomplete', () => {
  const f = setup();
  f.write(`${f.codex}.zst`);
  mkdirSync(join(f.home, '.codex', 'archived_sessions'));
  expect(discoverHistory(f.env, 'codex')).toEqual({
    incomplete: true,
    sources: [],
  });
  expect(discoverHistory(f.env, 'claude')).toEqual({
    incomplete: true,
    sources: [],
  });
  const project = join(f.home, '.claude', 'projects', '-work');
  mkdirSync(project, { recursive: true });
  for (let i = 0; i < 2100; i += 1) {
    writeFileSync(join(project, `unrelated-${i}`), '');
  }
  const bounded = discoverHistory(f.env, 'claude');
  expect(bounded.sources).toEqual([]);
  expect(bounded.incomplete).toBe(true);
});

test('refuses traversal, symlink components, nonregular files and invalid layouts', () => {
  const f = setup();
  f.write(f.claude);
  f.write(f.codex);
  const outside = join(f.home, 'outside.jsonl');
  f.write(outside);
  const linked = join(f.home, '.claude', 'projects', '-other');
  symlinkSync(join(f.home, '.claude', 'projects', '-work'), linked);
  const finalLink = join(
    f.home,
    '.claude',
    'projects',
    '-work',
    '018f1f04-95d1-7b31-b90f-fdfb913ad922.jsonl'
  );
  symlinkSync(outside, finalLink);
  const directory = join(
    f.home,
    '.claude',
    'projects',
    '-work',
    '018f1f04-95d1-7b31-b90f-fdfb913ad933.jsonl'
  );
  mkdirSync(directory);
  for (const path of [
    outside,
    join(linked, `${uuid}.jsonl`),
    finalLink,
    directory,
    join(f.home, '.claude', 'projects', '-work', '..', '..', 'other.jsonl'),
    'relative.jsonl',
  ]) {
    expect(() =>
      openHistorySource(f.env, { path, provider: 'claude' })
    ).toThrow();
  }
  expect(() =>
    openHistorySource(f.env, { path: f.claude, provider: 'codex' })
  ).toThrow();
  const found = discoverHistory(f.env, 'claude');
  expect(found.sources).toHaveLength(1);
  expect(found.incomplete).toBe(true);
});

test('refuses a configured root supplied through a symlink', () => {
  const f = setup();
  f.write(f.claude);
  const alias = join(f.home, 'alias');
  symlinkSync(join(f.home, '.claude'), alias);
  const env = { ...f.env, CLAUDE_CONFIG_DIR: alias };
  expect(discoverHistory(env, 'claude')).toEqual({
    incomplete: true,
    sources: [],
  });
  expect(() =>
    openHistorySource(env, {
      path: join(alias, 'projects', '-work', `${uuid}.jsonl`),
      provider: 'claude',
    })
  ).toThrow();
});
