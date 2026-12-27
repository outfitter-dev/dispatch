import { describe, expect, test } from 'bun:test';

import type { ManagedLaunchTarget } from '../src/runtime/managed-launch.js';
import { createRexLaunchSearch } from '../src/runtime/rex-launch-search.js';
import type { RexLaunchInventory } from '../src/runtime/rex-launch-search.js';

const target: ManagedLaunchTarget = {
  canonicalConversationId: 'ag_test',
  cwd: '/work',
  generation: 2,
  hostId: 'ho_test',
  nativeSessionId: 'native-session',
  profileKey: 'default',
  provider: 'claude',
  workspace: {
    hostId: 'ho_test',
    instanceId: 'instance:test',
    server: 'unix:///tmp/none.sock',
    sessionId: 'session:test',
    sessionLabel: 'dispatch',
    starterBlockId: 'block:starter',
    starterWindowId: 'window:starter',
  },
};

const RESUMED = '/bin/claude --resume native-session';

const live = (id: string, pid: number, cwd = '/work') => ({
  block_id: `block:${id}`,
  process: { child: { cwd, pid } },
  window_id: 'window:one',
});

const find = (
  blocks: RexLaunchInventory['blocks'],
  processes: Readonly<Record<number, string>>,
  options: Readonly<{
    blockId?: string;
    complete?: boolean;
    others?: readonly string[];
  }> = {}
) => {
  const running = new Map(
    Object.entries(processes).map(([pid, args]) => [Number(pid), args])
  );
  return createRexLaunchSearch({
    inventory: () => ({ blocks, complete: options.complete ?? true }),
    processes: () => running,
    readGeneration: (pid) =>
      running.get(pid) === RESUMED ? `started-${pid}` : null,
  })({
    blockId: options.blockId ?? null,
    otherBlockIds: new Set(options.others),
    target,
  });
};

describe('search for a resumed agent whose launch was not answered', () => {
  test('finds the process by its session', () => {
    expect(
      find([live('a', 1), live('b', 2)], { 1: 'vim', 2: RESUMED })
    ).toMatchObject({
      found: 'process',
      runtime: {
        blockId: 'block:b',
        processGeneration: 'started-2',
        processPid: 2,
        windowId: 'window:one',
      },
    });
  });

  test('is sure that nothing runs', () => {
    expect(find([], {})).toEqual({ found: 'nothing' });
    expect(find([live('a', 1)], { 1: '/bin/claude --model x' })).toEqual({
      found: 'nothing',
    });
    expect(
      find(
        [{ block_id: 'block:a', process: { last_exit: { exit_code: 1 } } }],
        {},
        { blockId: 'block:a' }
      )
    ).toEqual({ found: 'nothing' });
  });

  test.each([
    ['Rex changed meanwhile', () => find([], {}, { complete: false })],
    [
      'it runs twice',
      () => find([live('a', 1), live('b', 2)], { 1: RESUMED, 2: RESUMED }),
    ],
    [
      'it runs in another block than Rex returned',
      () => find([live('a', 1)], { 1: RESUMED }, { blockId: 'block:b' }),
    ],
    [
      'it runs in another folder',
      () => find([live('a', 1, '/other')], { 1: RESUMED }),
    ],
    [
      'the returned block runs something else',
      () => find([live('a', 1)], { 1: 'vim' }, { blockId: 'block:a' }),
    ],
    [
      'a CLI in its folder hides its command line',
      () => find([live('a', 1)], { 1: 'claude' }),
    ],
    ['its session runs outside of Rex', () => find([], { 7: RESUMED })],
  ])('stays unclear when %s', (_name, search) => {
    expect(search().found).toBe('unclear');
  });

  test('knows the hidden command lines of other agents', () => {
    expect(
      find([live('a', 1)], { 1: 'claude' }, { others: ['block:a'] })
    ).toEqual({ found: 'nothing' });
  });
});
