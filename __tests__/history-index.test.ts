import { afterEach, expect, test } from 'bun:test';
import {
  appendFileSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { executeTrail } from '@ontrails/core';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { historyIndex, historyQuery } from '../src/trails/history.js';
import { historyOutput, indexOutput } from '../src/history/contract.js';
import { operatorPermit } from './operator-permit-fixture.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});
const native = '018f1f04-95d1-7b31-b90f-fdfb913ad911';
const timestamp = '2026-12-31T08:00:00.000Z';
const codex = (text: string) =>
  `${JSON.stringify({
    payload: {
      content: [{ text, type: 'output_text' }],
      role: 'assistant',
      type: 'message',
    },
    timestamp,
    type: 'response_item',
  })}\n`;
const claude = (text: string) =>
  `${JSON.stringify({
    message: { content: text, role: 'user' },
    sessionId: native,
    timestamp,
    type: 'user',
  })}\n`;

const setup = () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-synthetic-history-'));
  const path = join(home, 'dispatch.db');
  let identity = openIdentityStore(path).unwrap();
  const hostId = identity.ensureHost({ name: 'studio' }).unwrap().id;
  const env = {
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    DISPATCH_HOST_ID: hostId,
    HOME: home,
  };
  const dir = join(env.CODEX_HOME, 'sessions', '2026', '12', '31');
  const project = join(env.CLAUDE_CONFIG_DIR, 'projects', '-fixture');
  mkdirSync(dir, { recursive: true });
  mkdirSync(project, { recursive: true });
  const rollout = join(dir, `rollout-2026-12-31T08-00-00-${native}.jsonl`);
  const transcript = join(project, `${native}.jsonl`);
  const opts = () => ({
    ctx: { env, permit: operatorPermit },
    resources: { [identityStoreResource.id]: identity },
  });
  cleanups.push(() => {
    identity.close();
    rmSync(home, { force: true, recursive: true });
  });
  const index = async (input: Record<string, unknown> = {}) => {
    const result = await executeTrail(historyIndex, input, opts());
    return indexOutput.parse(result.unwrap());
  };
  const query = async (input: Record<string, unknown> = {}) => {
    const result = await executeTrail(historyQuery, input, opts());
    return historyOutput.parse(result.unwrap());
  };
  return {
    env,
    hostId,
    get identity() {
      return identity;
    },
    index,
    opts,
    query,
    reopen: () => {
      identity.close();
      identity = openIdentityStore(path).unwrap();
    },
    rollout,
    transcript,
  };
};

test('the first bounded pass finds recent activity and durable continuation fills the middle exactly once', async () => {
  const f = setup();
  writeFileSync(
    f.rollout,
    `${JSON.stringify({
      payload: { id: native },
      type: 'session_meta',
    })}\n${codex('oldest')}${codex('x'.repeat(2048)).repeat(170)}${codex(
      'middle marker'
    )}${codex('y'.repeat(2048)).repeat(170)}${codex('newest')}`
  );
  expect(await f.query()).toMatchObject({
    items: [],
    partial: true,
    sources: [],
  });
  const first = await f.index({ provider: 'codex' });
  expect(first.bytesRead).toBeLessThan(524_300);
  const recent = await f.query({
    mode: 'search',
    provider: 'codex',
    text: 'NEWEST',
  });
  expect(recent).toMatchObject({
    items: [{ kind: 'assistant', text: 'newest' }],
    partial: true,
    stale: false,
  });
  const [source] = recent.sources;
  if (!source) {
    throw new Error('missing source');
  }
  expect(source.offset).toBeLessThan(source.tailStart);
  expect(source.nativeId).toBe(native);
  expect(source.status).toBe('partial');
  expect(
    await f.query({ mode: 'search', text: 'middle marker' })
  ).toMatchObject({ items: [], partial: true });
  f.reopen();
  for (let i = 0; i < 4; i += 1) {
    await f.index({ sourceId: source.id });
  }
  const done = await f.query({
    mode: 'search',
    sourceId: source.id,
    text: 'middle marker',
  });
  expect(done).toMatchObject({
    items: [{ text: 'middle marker' }],
    partial: false,
    stale: false,
  });
  expect(done.sources[0]?.itemCount).toBe(343);
  expect(await f.index({ sourceId: source.id })).toMatchObject({
    bytesRead: 0,
  });
  expect(
    await f.query({ limit: 1, mode: 'read', sourceId: source.id })
  ).toMatchObject({ items: [{ text: 'oldest' }] });
});

test('filtering is scoped by host, provider and exact native identity, then date, item, tool, path and text', async () => {
  const f = setup();
  const agent = f.identity
    .registerConversation({
      hostId: f.hostId,
      nativeConversationId: native,
      profileKey: 'default',
      provider: 'claude',
    })
    .unwrap().conversation.id;
  writeFileSync(
    f.transcript,
    `${
      claude('first') +
      JSON.stringify({
        message: {
          content: [
            {
              input: { file_path: '/work/file.ts' },
              name: 'Read',
              type: 'tool_use',
            },
          ],
          role: 'assistant',
        },
        sessionId: native,
        timestamp,
        type: 'assistant',
      })
    }\n`
  );
  writeFileSync(f.rollout, codex('file.ts'));
  await f.index();
  const filters = {
    agentId: agent,
    filePath: 'file.ts',
    from: '2026-12-30T00:00:00Z',
    itemType: 'tool_call',
    mode: 'search',
    provider: 'claude',
    text: 'work',
    to: '2027-01-01T00:00:00Z',
    tool: 'Read',
  };
  expect(await f.query(filters)).toMatchObject({
    items: [{ filePath: '/work/file.ts', kind: 'tool_call', tool: 'Read' }],
    partial: false,
    stale: false,
  });
  for (const change of [
    { provider: 'codex' },
    { from: '2026-12-31T09:00:00Z' },
    { to: timestamp },
    { tool: 'Write' },
    { itemType: 'user' },
    { filePath: 'no-match' },
    { text: 'other' },
  ]) {
    expect(await f.query({ ...filters, ...change })).toMatchObject({
      items: [],
    });
  }
  f.env.DISPATCH_HOST_ID = f.identity.ensureHost({ name: 'other' }).unwrap().id;
  expect(await f.query({ mode: 'search', text: 'file.ts' })).toMatchObject({
    items: [],
    partial: true,
  });
});

test('reads report stale content without refreshing it and replacement does not mix generations', async () => {
  const f = setup();
  writeFileSync(f.transcript, claude('before'));
  await f.index();
  const input = { mode: 'search', provider: 'claude', text: 'after' };
  appendFileSync(f.transcript, claude('after'));
  expect(await f.query(input)).toMatchObject({
    items: [],
    partial: true,
    stale: true,
  });
  await f.index();
  expect(await f.query(input)).toMatchObject({
    items: [{ text: 'after' }],
    partial: false,
    stale: false,
  });
  renameSync(f.transcript, `${f.transcript}.old`);
  expect(await f.query(input)).toMatchObject({
    items: [{ text: 'after' }],
    partial: true,
    stale: true,
  });
  writeFileSync(f.transcript, claude('replacement'));
  await f.index();
  expect(await f.query({ mode: 'search' })).toMatchObject({
    items: [{ text: 'replacement' }],
    stale: false,
  });
});

test('reading a shared native ID requires a provider or a source', async () => {
  const f = setup();
  writeFileSync(f.transcript, claude('claude only'));
  writeFileSync(f.rollout, codex('codex only'));
  await f.index();
  f.reopen();
  const read = { agentId: native, mode: 'read' };
  await expect(f.query(read)).rejects.toThrow(/provider or source ID/);
  await expect(f.query({ ...read, text: 'claude only' })).rejects.toThrow(
    /provider or source ID/
  );

  const list = await f.query({ agentId: native, mode: 'list' });
  expect(list.sources).toHaveLength(2);
  for (const { id, provider } of list.sources) {
    const expected = {
      items: [{ sourceId: id, text: `${provider} only` }],
      sources: [{ id, provider }],
    };
    expect(await f.query({ ...read, provider })).toMatchObject(expected);
    expect(await f.query({ ...read, sourceId: id })).toMatchObject(expected);
  }
  const search = await f.query({ agentId: native, mode: 'search' });
  expect(search.items.map((item) => item.text).toSorted()).toEqual([
    'claude only',
    'codex only',
  ]);
});

test('pagination binds filters, preserves stable ordering and refuses a changed snapshot', async () => {
  const f = setup();
  writeFileSync(f.transcript, claude('one') + claude('two') + claude('three'));
  await f.index();
  const input = { agentId: native, limit: 2, mode: 'read' };
  const first = await f.query(input);
  expect(first.items.map((i) => i.text)).toEqual(['one', 'two']);
  expect(first.nextCursor).toBeTruthy();
  const next = { ...input, cursor: first.nextCursor };
  expect(await f.query(next)).toMatchObject({
    items: [{ text: 'three' }],
    nextCursor: null,
  });
  await expect(f.query({ ...next, agentId: 'other' })).rejects.toThrow();
  appendFileSync(f.transcript, claude('four'));
  await f.index();
  await expect(f.query(next)).rejects.toThrow();
});

test('cleanup needs explicit confirmation, retains evidence and can rebuild from the source', async () => {
  const f = setup();
  const raw = claude('preserved');
  writeFileSync(f.transcript, raw);
  await f.index();
  const list = await f.query();
  const sourceId = list.sources[0]?.id;
  await expect(f.index({ clear: true, sourceId })).rejects.toThrow();
  expect(await f.index({ clear: true, confirm: true, sourceId })).toMatchObject(
    { removed: 1 }
  );
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [],
    partial: true,
  });
  expect(readFileSync(f.transcript, 'utf-8')).toBe(raw);
  expect(
    f.identity
      .databaseConnection()
      .query('SELECT removed FROM history_cleanups')
      .all()
  ).toEqual([{ removed: 1 }]);
  await f.index({ sourceId });
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [{ text: 'preserved' }],
    partial: false,
  });
});

test('source capacity is released by explicit cleanup and discovery cannot silently undo it', async () => {
  const f = setup();
  writeFileSync(f.transcript, claude('original'));
  const result = await f.index({ provider: 'claude' });
  const [sourceId] = result.sourceIds;
  const db = f.identity.databaseConnection();
  // Simulate the metadata cap without creating thousands of real files.
  db.exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<2047)
    INSERT INTO history_sources(host_id,provider,path,device,inode,mtime,modified_at,indexed_at,size,
      fingerprint,offset,tail_start,gaps,pending)
    SELECT host_id,provider,path||i,device,inode,mtime,modified_at,indexed_at,size,fingerprint,
      offset,tail_start,gaps,pending FROM history_sources,ids WHERE id=1`);
  writeFileSync(f.rollout, codex('new'));
  const input = { path: f.rollout, provider: 'codex' };
  expect(await f.index(input)).toMatchObject({
    partial: true,
    saturated: true,
    sourceIds: [],
  });
  expect(await f.index({ clear: true, confirm: true, sourceId })).toMatchObject(
    { removed: 1 }
  );
  expect(await f.index(input)).toMatchObject({
    partial: false,
    saturated: false,
  });
  expect(await f.index({ provider: 'claude' })).toMatchObject({
    bytesRead: 0,
    partial: true,
    sourceIds: [],
  });
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [],
    partial: true,
  });
});

test('a full content budget rolls back the complete page and its offset', async () => {
  const f = setup();
  writeFileSync(f.transcript, claude('retained'));
  const initial = await f.index({ provider: 'claude' });
  const [sourceId] = initial.sourceIds;
  const db = f.identity.databaseConnection();
  db.run('UPDATE history_items SET cost=67108864');
  appendFileSync(f.transcript, claude('new'));
  expect(await f.index({ sourceId })).toMatchObject({
    partial: true,
    saturated: true,
    sourceIds: [],
  });
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [{ text: 'retained' }],
    partial: true,
    stale: true,
  });
  db.run('UPDATE history_items SET cost=136');
  expect(await f.index({ sourceId })).toMatchObject({
    partial: false,
    saturated: false,
  });
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [{ text: 'retained' }, { text: 'new' }],
    partial: false,
    stale: false,
  });
});

test('a final partial JSON record recovers on append and a larger in-place rewrite resets its old entries', async () => {
  const f = setup();
  const record = claude('finished');
  writeFileSync(f.transcript, claude('before') + record.slice(0, -10));
  expect(await f.index({ provider: 'claude' })).toMatchObject({
    partial: true,
  });
  appendFileSync(f.transcript, record.slice(-10));
  expect(await f.index({ provider: 'claude' })).toMatchObject({
    partial: false,
  });
  const input = { agentId: native, mode: 'read', provider: 'claude' };
  expect(await f.query(input)).toMatchObject({
    items: [{ text: 'before' }, { text: 'finished' }],
    partial: false,
    stale: false,
  });
  writeFileSync(f.transcript, claude('replacement'.repeat(75)));
  expect(await f.index({ provider: 'claude' })).toMatchObject({
    partial: false,
    removed: 2,
  });
  expect(await f.query(input)).toMatchObject({
    items: [{ text: 'replacement'.repeat(75) }],
    partial: false,
    stale: false,
  });
});

test('malformed, clipped and skipped records are partial even on a miss', async () => {
  const f = setup();
  writeFileSync(f.transcript, `bad-json\n${claude('x'.repeat(4500))}`);
  await f.index();
  expect(await f.query({ mode: 'search', text: 'missing' })).toMatchObject({
    items: [],
    partial: true,
    sources: [{ gaps: 1, status: 'partial' }],
    stale: false,
  });
  expect(await f.query({ agentId: native, mode: 'read' })).toMatchObject({
    items: [{ truncated: true }],
    partial: true,
  });
});

test('refuses arbitrary files, conflicting selectors, ambiguous reads and dry runs', async () => {
  const f = setup();
  writeFileSync(f.transcript, claude('never read'));
  await expect(
    f.index({ path: f.transcript, provider: 'codex' })
  ).rejects.toThrow();
  await expect(f.index({ path: f.transcript, sourceId: 1 })).rejects.toThrow();
  await expect(f.query({ mode: 'read' })).rejects.toThrow();
  await expect(
    f.query({ from: timestamp, mode: 'search', to: timestamp })
  ).rejects.toThrow();
  const options = f.opts();
  const dry = await executeTrail(
    historyIndex,
    { provider: 'claude' },
    { ...options, ctx: { ...options.ctx, dryRun: true } }
  );
  expect(dry.isErr()).toBe(true);
  expect(await f.query()).toMatchObject({ partial: true, sources: [] });
});

test('new files make a prior inventory stale and rejected explicit pages leave a partial search', async () => {
  const f = setup();
  writeFileSync(f.transcript, claude('kept'));
  await f.index({ provider: 'claude' });
  const input = { mode: 'search', provider: 'claude', text: 'new-session' };
  expect(await f.query(input)).toMatchObject({ partial: false, stale: false });
  const nextId = native.replace(/11$/u, '22');
  const extra = f.transcript.replace(native, nextId);
  writeFileSync(extra, claude('new-session').replace(native, nextId));
  expect(await f.query(input)).toMatchObject({
    items: [],
    partial: true,
    stale: true,
  });
  const db = f.identity.databaseConnection();
  db.run('UPDATE history_items SET cost=67108864');
  expect(await f.index({ path: extra, provider: 'claude' })).toMatchObject({
    saturated: true,
  });
  expect(await f.query(input)).toMatchObject({ items: [], partial: true });
  db.run('UPDATE history_items SET cost=132');
  await f.index({ provider: 'claude' });
  expect(await f.query(input)).toMatchObject({
    items: [{ text: 'new-session' }],
    partial: false,
    stale: false,
  });
});

test('bounded discovery makes progress on the next requested pass', async () => {
  const f = setup();
  for (let i = 0; i < 6; i += 1) {
    const id = native.slice(0, -1) + String(i);
    writeFileSync(
      f.transcript.replace(native, id),
      claude('match').replace(native, id)
    );
  }
  const first = await f.index({ provider: 'claude' });
  expect(first.partial).toBe(true);
  expect(first.sourceIds).toHaveLength(4);
  const query = { mode: 'search', provider: 'claude', text: 'match' };
  expect(await f.query(query)).toMatchObject({ partial: true, stale: false });
  const second = await f.index({ provider: 'claude' });
  expect(second.sourceIds).toHaveLength(2);
  const page = await f.query(query);
  expect(page.items).toHaveLength(6);
  expect(page.partial).toBe(false);
});

test('Codex archive moves retain the source identity without duplicating indexed items', async () => {
  const f = setup();
  writeFileSync(f.rollout, codex('one') + codex('two'));
  const indexed = await f.index({ provider: 'codex' });
  const [sourceId] = indexed.sourceIds;
  const archived = join(
    f.env.CODEX_HOME,
    'archived_sessions',
    basename(f.rollout)
  );
  mkdirSync(join(archived, '..'), { recursive: true });
  for (const [from, to] of [
    [f.rollout, archived],
    [archived, f.rollout],
  ] as const) {
    renameSync(from, to);
    await f.index({ provider: 'codex' });
    const result = await f.query({ mode: 'read', sourceId });
    expect(result).toMatchObject({
      items: [{ text: 'one' }, { text: 'two' }],
      partial: false,
      sources: [{ id: sourceId, itemCount: 2, status: 'complete' }],
      stale: false,
    });
    const inventory = await f.query({ provider: 'codex' });
    expect(inventory.sources).toHaveLength(1);
  }
});

test('a moved cleared transcript stays cleared until an explicit refresh uses the same source', async () => {
  const f = setup();
  writeFileSync(f.rollout, codex('preserved'));
  const indexed = await f.index({ provider: 'codex' });
  const [sourceId] = indexed.sourceIds;
  await f.index({ clear: true, confirm: true, sourceId });
  const archived = join(
    f.env.CODEX_HOME,
    'archived_sessions',
    basename(f.rollout)
  );
  mkdirSync(join(archived, '..'), { recursive: true });
  renameSync(f.rollout, archived);
  expect(await f.index({ provider: 'codex' })).toMatchObject({
    bytesRead: 0,
    sourceIds: [],
  });
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [],
    partial: true,
    stale: false,
  });
  expect(await f.index({ path: archived, provider: 'codex' })).toMatchObject({
    sourceIds: [sourceId],
  });
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [{ text: 'preserved' }],
    partial: false,
    stale: false,
  });
  expect(
    f.identity
      .databaseConnection()
      .query('SELECT source_id,removed FROM history_cleanups')
      .all()
  ).toEqual([{ removed: 1, source_id: sourceId }]);
});

test('an explicit moved path continues the existing bounded index instead of starting over', async () => {
  const f = setup();
  writeFileSync(f.rollout, codex('x'.repeat(2048)).repeat(350));
  await f.index({ provider: 'codex' });
  const initial = await f.query({ provider: 'codex' });
  const [original] = initial.sources;
  if (!original) {
    throw new Error('Expected the indexed source');
  }
  const archived = join(
    f.env.CODEX_HOME,
    'archived_sessions',
    basename(f.rollout)
  );
  mkdirSync(join(archived, '..'), { recursive: true });
  renameSync(f.rollout, archived);
  expect(await f.index({ path: archived, provider: 'codex' })).toMatchObject({
    sourceIds: [original.id],
  });
  const result = await f.query({ sourceId: original.id });
  const [continued] = result.sources;
  if (!continued) {
    throw new Error('Expected the relocated source');
  }
  expect(continued.offset).toBeGreaterThan(original.offset);
  expect(continued.itemCount).toBeGreaterThan(original.itemCount);
  expect(continued.tailStart).toBe(original.tailStart);
});

test('independent copies and moved files with changed content do not inherit another source', async () => {
  for (const changed of [false, true]) {
    const f = setup();
    writeFileSync(f.rollout, codex('original'));
    await f.index({ provider: 'codex' });
    const archived = join(
      f.env.CODEX_HOME,
      'archived_sessions',
      basename(f.rollout)
    );
    mkdirSync(join(archived, '..'), { recursive: true });
    if (changed) {
      renameSync(f.rollout, archived);
      appendFileSync(archived, codex('changed'));
    } else {
      copyFileSync(f.rollout, archived);
    }
    await f.index({ provider: 'codex' });
    const inventory = await f.query({ provider: 'codex' });
    expect(inventory.sources).toHaveLength(2);
  }
});

test('an explicit refresh finds a moved cleared source before discovery', async () => {
  const f = setup();
  writeFileSync(f.rollout, codex('preserved'));
  const indexed = await f.index({ provider: 'codex' });
  const [sourceId] = indexed.sourceIds;
  await f.index({ clear: true, confirm: true, sourceId });
  const archived = join(
    f.env.CODEX_HOME,
    'archived_sessions',
    basename(f.rollout)
  );
  mkdirSync(join(archived, '..'), { recursive: true });
  renameSync(f.rollout, archived);
  expect(await f.index({ path: archived, provider: 'codex' })).toMatchObject({
    sourceIds: [sourceId],
  });
  expect(await f.query({ mode: 'read', sourceId })).toMatchObject({
    items: [{ text: 'preserved' }],
    partial: false,
    stale: false,
  });
});

test('a hardlink or a symlink at the old path does not establish a move', async () => {
  for (const linkedOldPath of [false, true]) {
    const f = setup();
    writeFileSync(f.rollout, codex('original'));
    await f.index({ provider: 'codex' });
    const archived = join(
      f.env.CODEX_HOME,
      'archived_sessions',
      basename(f.rollout)
    );
    mkdirSync(join(archived, '..'), { recursive: true });
    if (linkedOldPath) {
      renameSync(f.rollout, archived);
      symlinkSync(join(f.env.HOME, 'missing'), f.rollout);
    } else {
      linkSync(f.rollout, archived);
    }
    await f.index({ provider: 'codex' });
    const inventory = await f.query({ provider: 'codex' });
    expect(inventory.sources).toHaveLength(2);
  }
});
