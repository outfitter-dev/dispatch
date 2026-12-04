import { expect, test } from 'bun:test';

import { projectRexActivity } from '../src/runtime/rex-activity.js';

const status = (state: string, pid = 42, kind?: string) => ({
  app: 'antigravity',
  kind,
  owner: { pid },
  state,
  updated_at: '2026-12-04T19:41:46.553Z',
});

const pane = {
  block_id: 'block:synthetic',
  process: { foreground: { name: 'agy.1796413161179977000.old', pid: 42 } },
  process_generation: 'test-start-time',
  records: [status('working')],
  window_id: 'window:synthetic',
};

test('maps the current native report and publishes no terminal content', () => {
  expect(projectRexActivity(pane)).toEqual({
    attention: null,
    blockId: 'block:synthetic',
    processGeneration: 'test-start-time',
    processPid: 42,
    reportedAt: '2026-12-04T19:41:46.553Z',
    state: 'working',
    windowId: 'window:synthetic',
  });
  expect(
    projectRexActivity({
      ...pane,
      records: [status('blocked', 42, 'permission')],
    })
  ).toMatchObject({ attention: 'permission', state: 'waiting_for_input' });
  expect(
    projectRexActivity({ ...pane, records: [status('done')] })
  ).toMatchObject({ state: 'ready' });
});

test('gives exit precedence and never uses another process’s retained report', () => {
  expect(
    projectRexActivity({
      ...pane,
      process: { last_exit: { exit_code: 0 } },
      records: [status('idle')],
      reported_process_exited: true,
    })
  ).toMatchObject({
    processGeneration: null,
    processPid: null,
    state: 'exited',
  });
  expect(
    projectRexActivity({ ...pane, records: [status('blocked', 41)] })
  ).toMatchObject({ reportedAt: null, state: 'unknown' });
  expect(
    projectRexActivity({
      ...pane,
      process: { foreground: { name: 'zsh', pid: 43 } },
      records: [status('idle')],
    })
  ).toBeNull();
  expect(
    projectRexActivity({
      ...pane,
      process: { foreground: { name: 'zsh', pid: 43 } },
      records: [status('idle')],
      reported_process_exited: true,
    })
  ).toMatchObject({ processPid: null, state: 'exited' });
  expect(
    projectRexActivity({
      ...pane,
      process: { last_exit: { exit_code: 0 } },
      records: [status('idle')],
    })
  ).toBeNull();
});
