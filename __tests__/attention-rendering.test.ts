import { describe, expect, test } from 'bun:test';

import { createTestApp } from 'tui';

import { computeAttentionDigest } from '../src/tui/attention-queue.js';
import type { AttentionQueueItem } from '../src/tui/attention-queue.js';
import { createDashboardViewOptions } from '../src/tui/renderer.js';
import { createDashboardSession } from '../src/tui/session.js';

const approval = (context: string): AttentionQueueItem => ({
  agentId: 'rs_wide_scope',
  agentLabel: 'codex-wide',
  blockId: null,
  choices: [],
  contentDigest: computeAttentionDigest({
    context,
    kind: 'approval',
    summary: 'Run a command',
    targetGeneration: 1,
  }),
  context,
  createdAt: '2026-12-09T02:00:00.000Z',
  hostId: 'ho_01',
  id: 'att-wide-1',
  impact: 50,
  kind: 'approval',
  provider: 'codex',
  requiresDigestPin: true,
  resolvedAt: null,
  sourceMessageId: null,
  status: 'pending',
  summary: 'Run a command',
  targetGeneration: 1,
  updatedAt: '2026-12-09T02:00:00.000Z',
});

/** Everything the detail pane shows across all scroll positions. */
const renderDetails = (context: string, columns: number): string => {
  const item = approval(context);
  const session = createDashboardSession({
    listAttentionItems: () => [item],
    loadSnapshot: () => ({
      agents: [],
      attentionItems: [item],
      refreshedAt: '2026-12-09T02:00:00.000Z',
      warning: null,
      workspace: null,
    }),
    oscOutput: { write: () => true },
  });
  session.refresh();
  const app = createTestApp({
    ...createDashboardViewOptions(session.callbacks),
    columns,
    rows: 20,
  });
  app.settle();
  app.press('!');
  app.settle();
  const screens: string[] = [];
  for (let step = 0; step < 40; step += 1) {
    screens.push(app.screen().join('\n'));
    app.press(']');
    app.settle();
  }
  return screens.join('\n');
};

describe('Attention Queue approval preview', () => {
  test.each([
    ['CJK', '漢'.repeat(16)],
    ['fullwidth', 'Ａ'.repeat(40)],
    ['emoji', '👩‍💻'.repeat(20)],
    ['ambiguous and combining', 'e\u0301°±'.repeat(20)],
  ])('shows every token of a line that contains %s text', (_label, padding) => {
    const tokens = Array.from(
      { length: 12 },
      (_, index) => `token-${String(index)}-end`
    );
    const context = tokens.map((token) => `${padding} ${token}`).join(' ');
    for (const columns of [60, 80, 121]) {
      const shown = renderDetails(context, columns);
      for (const token of tokens) {
        expect(shown).toContain(token);
      }
    }
  });

  test('shows direction and invisible format characters as code points', () => {
    const shown = renderDetails('run \u202Etxt.exe\u2066 a\u200Bb 👩‍💻', 121);
    expect(shown).toContain('<U+202E>txt.exe<U+2066>');
    expect(shown).toContain('a<U+200B>b');
    expect(shown).toContain('👩‍💻');
    expect(shown).not.toContain('\u202E');
  });

  test('shows invisible letters and joiners as code points and keeps emoji whole', () => {
    const shown = renderDetails('a\u3164b c\u034Fd e\uFE0Ff ❤️ 1️⃣ ❤️‍🔥', 121);
    expect(shown).toContain('a<U+3164>b c<U+034F>d e<U+FE0F>f');
    expect(shown.match(/<U\+/g)?.length).toBe(
      (shown.match(/a<U\+3164>b/g)?.length ?? 0) * 3
    );
  });

  test('shows carriage returns and blanks at the end of a line', () => {
    const shown = renderDetails(
      'one \\ \nnext\ntwo \\\t\nthree \\\nfour\rfive\r\nsix\u001B[8mseven a\tb',
      121
    );
    expect(shown).toContain('one \\<U+0020>');
    expect(shown).toContain('two \\<U+0009>');
    expect(shown).toMatch(/three \\ /);
    expect(shown).toContain('four<U+000D>five<U+000D>');
    expect(shown).toContain('six␛[8mseven a b');
  });

  test('keeps indentation and blank lines of the previewed scope', () => {
    const shown = renderDetails('first\n\n    indented', 121);
    expect(shown).toMatch(/first[^\n]*\n[^\n]*\n[^\n]*│ {5}indented/);
  });
});
