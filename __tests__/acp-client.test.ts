import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withLocalAcpSession } from '../src/providers/acp-client.js';

const executable = process.execPath;
const fixture = fileURLToPath(
  new URL('../fixtures/acp/agent.ts', import.meta.url)
);
const directories: string[] = [];
const setup = (mode = 'normal') => {
  const cwd = mkdtempSync(join(tmpdir(), 'dispatch-acp-'));
  directories.push(cwd);
  const log = join(cwd, 'calls');
  return { args: [fixture, mode, log], cwd, executable, log };
};

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

test('prompts once, scopes updates, and reloads the exact session in a new process', async () => {
  const options = setup();
  const updates: string[] = [];
  const onUpdate = (notification: { sessionId: string }) =>
    updates.push(notification.sessionId);
  const sessionId = await withLocalAcpSession(
    { ...options, onUpdate },
    async (session) => {
      const result = await session.prompt('test prompt');
      expect(result.stopReason).toBe('end_turn');
      return session.id;
    }
  );
  const loadedId = await withLocalAcpSession(
    { ...options, onUpdate, sessionId },
    (session) => session.id
  );
  expect(loadedId).toBe(sessionId);
  expect(updates).toEqual([sessionId, sessionId]);
  expect(readFileSync(options.log, 'utf-8').trim().split('\n')).toEqual([
    'initialize',
    'session/new',
    'session/prompt',
    'initialize',
    'session/load',
  ]);
});

test('checks load support before attempting to reload a session', async () => {
  const options = setup('no-load');
  await expect(
    withLocalAcpSession({ ...options, sessionId: 'known' }, () => null)
  ).rejects.toThrow('session loading');
  expect(readFileSync(options.log, 'utf-8')).toBe('initialize\n');
});

test('rejects an unsupported negotiated protocol version', async () => {
  const options = setup('version-mismatch');
  await expect(withLocalAcpSession(options, () => null)).rejects.toThrow(
    'protocol version'
  );
  expect(readFileSync(options.log, 'utf-8')).toBe('initialize\n');
});

test.each(['disconnect', 'stall'])(
  'ends a %s without resubmitting the prompt',
  async (mode) => {
    const options = setup(mode);
    await expect(
      withLocalAcpSession({ ...options, deadlineMs: 1500 }, (session) =>
        session.prompt('send only once')
      )
    ).rejects.toThrow(mode === 'stall' ? 'deadline' : 'closed');
    expect(
      readFileSync(options.log, 'utf-8').match(/session\/prompt/g)
    ).toHaveLength(1);
    const pid = Number(readFileSync(`${options.log}.pid`, 'utf-8'));
    expect(() => process.kill(pid, 0)).toThrow();
  }
);

test('declines an agent permission request and rejects a second in-flight prompt', async () => {
  const options = setup('permission');
  await withLocalAcpSession(options, async (session) => {
    const turn = session.prompt('first prompt');
    await expect(session.prompt('second prompt')).rejects.toThrow(
      'already in flight'
    );
    await turn;
  });
  const requests = readFileSync(options.log, 'utf-8');
  expect(requests.match(/session\/prompt/g)).toHaveLength(1);
  expect(requests).toContain('permission/cancelled');
});

test('selects the advertised rejection for a permission request during a prompt', async () => {
  const options = setup('permission-reject');
  await withLocalAcpSession(options, (session) =>
    session.prompt('test prompt')
  );
  expect(readFileSync(options.log, 'utf-8')).toContain('permission/reject');
});
