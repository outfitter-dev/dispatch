import { afterEach, expect, test } from 'bun:test';
import {
  closeSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readHistoryWindows } from '../src/history/windows.js';
import type { WindowState } from '../src/history/windows.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const fixture = (text: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-history-window-'));
  const path = join(directory, 'session.jsonl');
  writeFileSync(path, text);
  const fd = openSync(path, 'r');
  cleanups.push(() => {
    closeSync(fd);
    rmSync(directory, { force: true, recursive: true });
  });
  let size = Buffer.byteLength(text);
  return {
    append: (value: string) => {
      appendFileSync(path, value);
      size += Buffer.byteLength(value);
    },
    read: (previous: WindowState | null = null) =>
      readHistoryWindows(fd, size, previous),
    size: () => size,
  };
};

test('small files return byte offsets, UTF-8 text and a replayable final line', () => {
  const first = '{"text":"élan 🚲"}\n';
  const last = '{"text":"end"}';
  const f = fixture(first + last);
  const page = f.read();
  expect(page.lines).toEqual([
    { line: first.trimEnd(), offset: 0 },
    { line: last, offset: Buffer.byteLength(first) },
  ]);
  expect(page.state).toEqual({
    offset: f.size(),
    partialLine: Buffer.byteLength(first),
    size: f.size(),
    tailStart: f.size(),
  });
  expect(page.gaps).toBe(0);
  expect(f.read(page.state)).toMatchObject({
    bytesRead: 0,
    lines: [],
    state: page.state,
  });
  f.append('\n{"text":"next"}\n');
  const appended = f.read(page.state);
  expect(appended.lines).toEqual([
    { line: last, offset: Buffer.byteLength(first) },
    { line: '{"text":"next"}', offset: Buffer.byteLength(`${first}${last}\n`) },
  ]);
  expect(appended.state.partialLine).toBeNull();
});

test('recent records precede bounded gap continuation without losing or duplicating records', () => {
  const text = `${Array.from({ length: 12_000 }, (_, i) =>
    JSON.stringify({ i, text: 'a'.repeat(80) })
  ).join('\n')}\n`;
  const f = fixture(text);
  let page = f.read();
  expect(page.state.offset).toBeLessThan(page.state.tailStart);
  expect(page.bytesRead).toBeLessThanOrEqual(512 * 1024);
  expect(page.lines.at(0)?.line).toContain('"i":0');
  expect(page.lines.at(-1)?.line).toContain('"i":11999');
  const seen = new Map(page.lines.map((line) => [line.offset, line.line]));
  let rounds = 0;
  while (page.state.offset !== page.state.tailStart) {
    const before = page.state.offset;
    page = f.read(page.state);
    expect(page.bytesRead).toBeLessThanOrEqual(512 * 1024);
    expect(page.state.offset).toBeGreaterThan(before);
    for (const line of page.lines) {
      expect(seen.has(line.offset)).toBe(false);
      seen.set(line.offset, line.line);
    }
    rounds += 1;
    expect(rounds).toBeLessThan(20);
  }
  expect(seen.size).toBe(12_000);
  expect([...seen.values()].every((line) => JSON.parse(line))).toBe(true);
});

test('an append exposes the latest tail while retaining an unfinished older gap', () => {
  const f = fixture(
    `${Array.from({ length: 14_000 }, (_, i) =>
      JSON.stringify({ i, text: 'b'.repeat(80) })
    ).join('\n')}\n`
  );
  const first = f.read();
  f.append('{"text":"just appended"}\n');
  const next = f.read(first.state);
  expect(next.lines.at(-1)?.line).toBe('{"text":"just appended"}');
  expect(next.state.offset).toBeGreaterThanOrEqual(first.state.offset);
  expect(next.state.offset).toBeLessThan(next.state.tailStart);
  expect(next.bytesRead).toBeLessThanOrEqual(512 * 1024);
});

test('oversized records never stall or emit fragments as lines', () => {
  const f = fixture(
    `{"text":"${'x'.repeat(2 * 1024 * 1024)}"}\n{"text":"after"}\n`
  );
  let page = f.read();
  const found = page.lines.map((line) => line.line);
  let { gaps } = page;
  for (
    let i = 0;
    page.state.offset !== page.state.tailStart && i < 20;
    i += 1
  ) {
    const before = page.state.offset;
    page = f.read(page.state);
    expect(page.state.offset).toBeGreaterThan(before);
    expect(page.bytesRead).toBeLessThanOrEqual(512 * 1024);
    gaps += page.gaps;
    found.push(...page.lines.map((line) => line.line));
  }
  expect(page.state.offset).toBe(page.state.tailStart);
  expect(gaps).toBeGreaterThan(0);
  expect(found).toEqual(['{"text":"after"}']);
});

test('a final incomplete JSON record is replayed when its bytes are finished', () => {
  const f = fixture('{"text":"first"}\n{"text":"par');
  const first = f.read();
  expect(first.state.partialLine).toBe(Buffer.byteLength('{"text":"first"}\n'));
  f.append('tial"}\n');
  expect(f.read(first.state).lines).toEqual([
    {
      line: '{"text":"partial"}',
      offset: Buffer.byteLength('{"text":"first"}\n'),
    },
  ]);
});

test('continuation preserves the replay offset of an unfinished record whose start the tail missed', () => {
  const complete = '{"a":123}\n'.repeat(9000);
  const unfinished = `{"text":"${'x'.repeat(205 * 1024)}`;
  const f = fixture(`${complete}${unfinished}`);
  const first = f.read();
  expect(first.state.partialLine).toBeNull();
  const continued = f.read(first.state);
  expect(continued.lines.at(-1)).toEqual({
    line: unfinished,
    offset: Buffer.byteLength(complete),
  });
  expect(continued.state.partialLine).toBe(Buffer.byteLength(complete));
  expect(continued.state.offset).toBe(continued.state.tailStart);
  f.append('"}\n');
  const appended = f.read(continued.state);
  expect(appended.lines).toEqual([
    {
      line: `${unfinished}"}`,
      offset: Buffer.byteLength(complete),
    },
  ]);
  expect(appended.state.partialLine).toBeNull();
  expect(appended.gaps).toBe(0);
  expect(appended.bytesRead).toBeLessThanOrEqual(512 * 1024);
});

test('an empty file and a complete newline-terminated file have no partial line', () => {
  const f = fixture('');
  const empty = f.read();
  expect(empty).toEqual({
    bytesRead: 0,
    gaps: 0,
    lines: [],
    state: { offset: 0, partialLine: null, size: 0, tailStart: 0 },
  });
  f.append('{"text":"now"}\n');
  expect(f.read(empty.state)).toMatchObject({
    gaps: 0,
    state: {
      offset: f.size(),
      partialLine: null,
      size: f.size(),
      tailStart: f.size(),
    },
  });
});

test('records spanning the head boundary are recovered whole during continuation', () => {
  const first = '{"text":"start"}\r\n';
  const wide = JSON.stringify({ text: 'é'.repeat(50_000) });
  const rest = Array.from({ length: 4000 }, (_, i) =>
    JSON.stringify({ i, text: 'z'.repeat(90) })
  ).join('\n');
  const f = fixture(`${first}${wide}\n${rest}\n`);
  let page = f.read();
  expect(page.lines.some((line) => line.line === wide)).toBe(false);
  expect(page.lines[0]).toEqual({ line: first.trimEnd(), offset: 0 });
  page = f.read(page.state);
  expect(page.lines[0]).toEqual({
    line: wide,
    offset: Buffer.byteLength(first),
  });
  expect(page.gaps).toBe(0);
});

test('a large append to a complete file starts with bounded recent coverage', () => {
  const f = fixture('{"text":"old"}\n');
  const first = f.read();
  const appended = Array.from({ length: 10_000 }, (_, i) =>
    JSON.stringify({ i, text: '🚲'.repeat(40) })
  ).join('\n');
  f.append(`${appended}\n`);
  const next = f.read(first.state);
  expect(next.lines[0]?.offset).toBe(first.state.size);
  expect(next.lines.at(-1)?.line).toContain('"i":9999');
  expect(next.state.offset).toBeLessThan(next.state.tailStart);
  expect(next.bytesRead).toBeLessThanOrEqual(512 * 1024);
  expect(next.lines.every((line) => !line.line.includes('\uFFFD'))).toBe(true);
});

test('truncated files require the caller to reset file identity', () => {
  const f = fixture('{"text":"old"}\n');
  const first = f.read();
  expect(() =>
    readHistoryWindows(0, first.state.size - 1, first.state)
  ).toThrow('Reset history windows');
  expect(() => readHistoryWindows(0, -1, null)).toThrow(
    'Invalid history file size'
  );
});
