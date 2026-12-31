import { expect, test } from 'bun:test';

import { parseHistoryLine } from '../src/history/parse.js';

const at = '2026-12-31T12:00:00.000Z';
const parse = (provider: 'claude' | 'codex', record: unknown) =>
  parseHistoryLine(provider, JSON.stringify(record));

test('Claude messages expose public text and tools while excluding thinking and images', () => {
  const result = parse('claude', {
    message: {
      content: [
        { thinking: 'hidden thought', type: 'thinking' },
        { text: 'Public answer', type: 'text' },
        { source: { data: 'base64-private' }, type: 'image' },
        {
          input: { file_path: '/repo/README.md' },
          name: 'Read',
          type: 'tool_use',
        },
      ],
      role: 'assistant',
    },
    sessionId: 'claude-test-session',
    timestamp: at,
    type: 'assistant',
  });
  expect(result.nativeId).toBe('claude-test-session');
  expect(result.malformed).toBe(false);
  expect(result.items).toEqual([
    {
      filePath: null,
      kind: 'assistant',
      text: 'Public answer',
      timestamp: at,
      tool: null,
      truncated: false,
    },
    {
      filePath: '/repo/README.md',
      kind: 'tool_call',
      text: '{"file_path":"/repo/README.md"}',
      timestamp: at,
      tool: 'Read',
      truncated: false,
    },
  ]);
});

test('Claude user messages normalize tool results and preserve ordinary user text', () => {
  const result = parse('claude', {
    message: {
      content: [
        { text: 'Continue', type: 'text' },
        {
          content: [
            { text: 'read content', type: 'text' },
            { data: 'private', type: 'image' },
          ],
          tool_use_id: 'call-1',
          type: 'tool_result',
        },
      ],
      role: 'user',
    },
    timestamp: at,
    type: 'user',
  });
  expect(result.items.map((item) => [item.kind, item.text])).toEqual([
    ['user', 'Continue'],
    ['tool_result', 'read content'],
  ]);
});

test('Codex canonical response items include messages and ignore duplicated event messages', () => {
  expect(
    parse('codex', { payload: { id: 'codex-session' }, type: 'session_meta' })
  ).toEqual({ items: [], malformed: false, nativeId: 'codex-session' });
  const user = parse('codex', {
    payload: {
      content: [{ text: 'Run tests', type: 'input_text' }],
      role: 'user',
      type: 'message',
    },
    timestamp: at,
    type: 'response_item',
  });
  expect(user.items[0]).toEqual({
    filePath: null,
    kind: 'user',
    text: 'Run tests',
    timestamp: at,
    tool: null,
    truncated: false,
  });
  expect(
    parse('codex', {
      payload: { message: 'Run tests', type: 'user_message' },
      type: 'event_msg',
    }).items
  ).toEqual([]);
  expect(
    parse('codex', {
      payload: {
        channel: 'analysis',
        content: [{ text: 'private reasoning', type: 'output_text' }],
        role: 'assistant',
        type: 'message',
      },
      type: 'response_item',
    }).items
  ).toEqual([]);
  expect(
    parse('codex', {
      payload: {
        encrypted_content: 'private',
        summary: [{ text: 'reasoning', type: 'summary_text' }],
        type: 'reasoning',
      },
      type: 'response_item',
    }).items
  ).toEqual([]);
});

test('Codex function and custom tool calls expose bounded arguments, paths and outputs', () => {
  const call = parse('codex', {
    payload: {
      arguments: '{"file_path":"/repo/a.ts"}',
      name: 'read_file',
      type: 'function_call',
    },
    timestamp: at,
    type: 'response_item',
  });
  expect(call.items[0]).toEqual({
    filePath: '/repo/a.ts',
    kind: 'tool_call',
    text: '{"file_path":"/repo/a.ts"}',
    timestamp: at,
    tool: 'read_file',
    truncated: false,
  });
  expect(
    parse('codex', {
      payload: { output: 'all passed', type: 'function_call_output' },
      timestamp: at,
      type: 'response_item',
    }).items[0]?.text
  ).toBe('all passed');
  expect(
    parse('codex', {
      payload: {
        input: 'patch text',
        name: 'apply_patch',
        type: 'custom_tool_call',
      },
      type: 'response_item',
    }).items[0]
  ).toMatchObject({
    kind: 'tool_call',
    text: 'patch text',
    tool: 'apply_patch',
  });
});

test('plain role records and system messages normalize without copying unknown metadata', () => {
  expect(
    parse('claude', { content: 'hello', role: 'user' }).items[0]
  ).toMatchObject({ kind: 'user', text: 'hello', timestamp: null });
  expect(
    parse('codex', {
      payload: {
        content: [{ text: 'visible', type: 'output_text' }],
        role: 'assistant',
      },
      type: 'response_item',
    }).items[0]?.text
  ).toBe('visible');
  expect(
    parse('claude', {
      message: { content: 'system instruction', role: 'system' },
      type: 'system',
    }).items[0]?.kind
  ).toBe('system');
  expect(
    parse('claude', { privateMetadata: 'hidden', type: 'progress' }).items
  ).toEqual([]);
});

test('invalid JSON is explicit and invalid timestamps never become guessed times', () => {
  expect(parseHistoryLine('claude', 'broken')).toEqual({
    items: [],
    malformed: true,
  });
  expect(parseHistoryLine('codex', '')).toEqual({
    items: [],
    malformed: false,
  });
  expect(parse('codex', null)).toEqual({ items: [], malformed: false });
  expect(
    parse('claude', { content: 'x', role: 'user', timestamp: 'not-a-time' })
      .items[0]?.timestamp
  ).toBeNull();
});

test('text, tool names, paths and the item count have explicit limits', () => {
  const result = parse('claude', {
    message: {
      content: [
        { text: 'x'.repeat(5000), type: 'text' },
        {
          input: { path: `/${'a'.repeat(2000)}` },
          name: 'n'.repeat(200),
          type: 'tool_use',
        },
      ],
      role: 'assistant',
    },
    type: 'assistant',
  });
  expect(result.items[0]?.text.length).toBe(4096);
  expect(result.items[0]?.truncated).toBe(true);
  expect(result.items[1]?.tool?.length).toBe(128);
  expect(result.items[1]?.filePath?.length).toBe(1024);
  expect(result.items[1]?.truncated).toBe(true);
  const many = parse('claude', {
    message: {
      content: Array.from({ length: 100 }, () => ({ text: 'x', type: 'text' })),
      role: 'assistant',
    },
    type: 'assistant',
  });
  expect(many.items).toHaveLength(64);
  expect(many.items.at(-1)?.truncated).toBe(true);
});
