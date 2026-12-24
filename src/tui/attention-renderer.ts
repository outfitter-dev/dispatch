import {
  drawBox,
  inset,
  Listbox,
  mergeStyles,
  paint,
  ScrollArea,
  split,
  surfaceOf,
  text,
  truncate,
  wrap,
} from 'tui';
import type { Frame, Key, Rect, StyleInput } from 'tui';

import type {
  AttentionItemKind,
  AttentionQueueItem,
} from './attention-queue.js';
import { getSelectedAttentionItem } from './dashboard-state.js';
import type { AttentionBanner, DashboardState } from './dashboard-state.js';
import type { DashboardLayoutInfo } from './renderer.js';

export type AttentionViewCallbacks = Readonly<{
  onAnswerAttention: (choiceIndex: number) => void;
  onApproveAttention: () => void;
  onCloseAttention: () => void;
  onConfirmAttention: () => void;
  onHighlightAttention: (itemId: string) => void;
  onMoveAttention: (delta: -1 | 1) => void;
  onQuit: () => void;
  onRefresh: () => void;
  onSkipAttention: () => void;
  onSurfaceAttentionWorker: () => void;
}>;

const KIND_BADGE: Readonly<Record<AttentionItemKind, string>> = {
  approval: '[APPROVAL]',
  completion: '[COMPLETE]',
  question: '[QUESTION]',
};

const KIND_TITLE: Readonly<Record<AttentionItemKind, string>> = {
  approval: 'Approval',
  completion: 'Proposed Completion',
  question: 'Question',
};

const kindBadgeStyle = (frame: Frame, kind: AttentionItemKind): StyleInput => {
  if (kind === 'approval') {
    return mergeStyles(frame.theme.destructive, { bold: true });
  }
  if (kind === 'question') {
    return mergeStyles(frame.theme.warning, { bold: true });
  }
  return mergeStyles(frame.theme.success, { bold: true });
};

const drawAttentionHeaderBar = (
  frame: Frame,
  rect: Rect,
  state: DashboardState
): void => {
  paint(frame, rect, surfaceOf(frame.theme, null) ?? {});
  let approvals = 0;
  let questions = 0;
  let completions = 0;
  for (const item of state.attentionItems) {
    if (item.kind === 'approval') {
      approvals += 1;
    } else if (item.kind === 'question') {
      questions += 1;
    } else {
      completions += 1;
    }
  }
  const title = 'Attention Queue';
  text(
    frame,
    rect.x + 1,
    rect.y,
    truncate(title, Math.max(0, rect.columns - 2)),
    mergeStyles(frame.theme.primary, { bold: true }),
    rect
  );
  const summary = [
    `Approvals:${String(approvals)}`,
    `Questions:${String(questions)}`,
    `Completions:${String(completions)}`,
    `Pending:${String(state.attentionItems.length)}`,
  ].join('  ');
  const summaryX = rect.x + title.length + 3;
  const remainingWidth = rect.columns - (title.length + 4);
  if (remainingWidth > 0) {
    text(
      frame,
      summaryX,
      rect.y,
      truncate(summary, remainingWidth),
      frame.theme.info,
      rect
    );
  }
};

const drawAttentionBannerBar = (
  frame: Frame,
  rect: Rect,
  banner: AttentionBanner
): void => {
  let prefix = '';
  let style: StyleInput = frame.theme.info;
  if (banner.kind === 'stale_digest') {
    prefix = '! SCOPE CHANGED: ';
    style = mergeStyles(frame.theme.destructive, { bold: true });
  } else if (banner.kind === 'error') {
    prefix = '! ';
    style = mergeStyles(frame.theme.destructive, { bold: true });
  }
  text(
    frame,
    rect.x + 1,
    rect.y,
    truncate(`${prefix}${banner.message}`, Math.max(0, rect.columns - 2)),
    style,
    rect
  );
};

// Inside an emoji sequence, a joiner or variation selector is part of the picture.
const HIDDEN_FORMAT_PATTERN =
  /(?!(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic})|(?<=\p{Emoji})[\uFE0E\uFE0F])[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const codePointLabel = (char: string): string =>
  `<U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}>`;

/** Shows characters that are invisible or reorder text as `<U+XXXX>`. */
const revealFormatCharacters = (value: string): string =>
  value.replaceAll(HIDDEN_FORMAT_PATTERN, codePointLabel);

/**
 * Shows blanks that wrapping would drop or change: a carriage return anywhere,
 * and any blank at the end of a line, where it can change what a command means.
 */
const revealLostBlanks = (line: string): string => {
  const content = line.trimEnd();
  const trailing = Array.from(line.slice(content.length), codePointLabel);
  return content.replaceAll('\r', codePointLabel) + trailing.join('');
};

/** Wraps by terminal cells, so the viewport never clips part of a line. */
const wrapLine = (frame: Frame, line: string, maxWidth: number): string[] =>
  line.length === 0
    ? ['']
    : wrap(
        revealLostBlanks(revealFormatCharacters(line)),
        Math.max(1, maxWidth),
        frame.cells.ambiguousWidth
      );

const buildAttentionDetailLines = (item: AttentionQueueItem): string[] => {
  const lines: string[] = ['Summary:', ...item.summary.split('\n'), ''];
  const contextLines =
    item.context.trim().length > 0
      ? item.context.split('\n')
      : ['(No additional context supplied)'];
  lines.push('Context:', ...contextLines, '');

  if (item.kind === 'approval') {
    lines.push(
      'Choices:',
      `  [a] Approve pinned scope (sha256:${item.contentDigest.slice(0, 12)})`,
      '  [f / Enter] Open live float for asking worker',
      '  [s] Skip'
    );
    return lines;
  }

  if (item.kind === 'question') {
    lines.push('Choices:');
    if (item.choices.length === 0) {
      lines.push('  (No preset choices available — press f to attach float)');
    } else {
      for (let index = 0; index < item.choices.length; index += 1) {
        const choice = item.choices[index];
        if (choice !== undefined) {
          lines.push(`  [${String(index + 1)}] ${choice.label}`);
        }
      }
    }
    lines.push('  [f / Enter] Open live float for asking worker', '  [s] Skip');
    return lines;
  }

  lines.push(
    'Note: Agent-proposed completion remains distinct from delivery ACK until confirmed.',
    'Choices:',
    '  [c] Confirm completion',
    '  [f / Enter] Open live float for asking worker',
    '  [s] Skip'
  );
  return lines;
};

const computeAttentionListOffset = (
  items: readonly AttentionQueueItem[],
  selectedId: string | null,
  viewportRows: number
): number => {
  if (items.length <= viewportRows || viewportRows <= 0) {
    return 0;
  }
  const selectedIndex = items.findIndex((item) => item.id === selectedId);
  if (selectedIndex === -1 || selectedIndex < viewportRows) {
    return 0;
  }
  return Math.min(
    Math.max(0, items.length - viewportRows),
    Math.max(0, selectedIndex - viewportRows + 2)
  );
};

const drawAttentionListPane = (
  frame: Frame,
  rect: Rect,
  state: DashboardState,
  callbacks: AttentionViewCallbacks
): void => {
  const title = truncate(
    `Pending (${String(state.attentionItems.length)})`,
    Math.max(8, rect.columns - 4)
  );
  const inner = drawBox(frame.cells, rect, {
    border: 'rounded',
    style: frame.styles.style(frame.theme.focusBorder),
    title,
    titleStyle: frame.styles.style(frame.theme.heading),
  });

  if (state.attentionItems.length === 0) {
    text(
      frame,
      inner.x + 1,
      inner.y,
      truncate(
        'Attention Queue clear — no waiting items.',
        Math.max(0, inner.columns - 2)
      ),
      frame.theme.muted,
      inner
    );
    return;
  }

  const listItems = state.attentionItems.map((item) => ({
    label: `${KIND_BADGE[item.kind]} ${item.agentLabel}: ${item.summary}`,
    value: item.id,
  }));

  Listbox.Root(
    frame,
    {
      defaultHighlighted:
        state.selectedAttentionId ?? state.attentionItems[0]?.id,
      highlighted: state.selectedAttentionId ?? '',
      id: 'attention-queue',
      items: listItems,
      label: 'Attention Queue',
      onHighlight: (value) => {
        callbacks.onHighlightAttention(value);
      },
      onValueChange: () => {
        callbacks.onSurfaceAttentionWorker();
      },
      tabIndex: -1,
      typeahead: false,
      value: state.selectedAttentionId ?? '',
    },
    (root) => {
      Listbox.Content(root, inner, (part) => {
        const viewport = part.rect;
        const offset = computeAttentionListOffset(
          state.attentionItems,
          state.selectedAttentionId,
          viewport.rows
        );
        const visible = state.attentionItems.slice(
          offset,
          offset + viewport.rows
        );

        for (let rowIndex = 0; rowIndex < visible.length; rowIndex += 1) {
          const item = visible[rowIndex];
          if (item === undefined) {
            continue;
          }
          const rowRect: Rect = {
            columns: viewport.columns,
            rows: 1,
            x: viewport.x,
            y: viewport.y + rowIndex,
          };
          const badge = KIND_BADGE[item.kind];
          const impactTag = item.impact > 0 ? ` P${String(item.impact)}` : '';
          const itemLabel = `${badge} ${item.agentLabel}${impactTag} ${item.summary}`;

          Listbox.Item(
            root,
            rowRect,
            (itemPart) => {
              const isSelected = item.id === state.selectedAttentionId;
              const rowStyle: StyleInput = isSelected
                ? frame.theme.highlight
                : {};
              paint(frame, itemPart.rect, rowStyle);
              const pointer = isSelected ? '>' : ' ';
              const leftText = `${pointer} ${badge} `;
              text(
                frame,
                itemPart.rect.x + 1,
                itemPart.rect.y,
                truncate(leftText, Math.max(0, itemPart.rect.columns - 2)),
                isSelected
                  ? mergeStyles(rowStyle, kindBadgeStyle(frame, item.kind))
                  : kindBadgeStyle(frame, item.kind),
                itemPart.rect
              );
              const textX = itemPart.rect.x + 1 + leftText.length;
              const avail = itemPart.rect.x + itemPart.rect.columns - textX - 1;
              if (avail > 0) {
                text(
                  frame,
                  textX,
                  itemPart.rect.y,
                  truncate(
                    revealFormatCharacters(
                      `${item.agentLabel}${impactTag} · ${item.summary}`
                    ),
                    avail
                  ),
                  isSelected ? rowStyle : {},
                  itemPart.rect
                );
              }
            },
            { label: itemLabel, value: item.id }
          );
        }
      });
    }
  );
};

const drawAttentionDetailPane = (
  frame: Frame,
  rect: Rect,
  state: DashboardState,
  compact: boolean,
  onRegisterDetailScroll?: (handler: (key: Key) => boolean) => void
): void => {
  const selected = getSelectedAttentionItem(state);
  const selectedIndex =
    selected === null
      ? -1
      : state.attentionItems.findIndex((item) => item.id === selected.id);
  const positionTag =
    compact && selectedIndex >= 0
      ? ` [${String(selectedIndex + 1)}/${String(state.attentionItems.length)}]`
      : '';

  const title =
    selected === null
      ? 'Triage'
      : truncate(
          `${KIND_TITLE[selected.kind]} · ${selected.agentLabel} (${selected.provider})${positionTag}`,
          Math.max(8, rect.columns - 4)
        );
  const inner = drawBox(frame.cells, rect, {
    border: 'rounded',
    style: frame.styles.style(frame.theme.border),
    title,
    titleStyle: frame.styles.style(frame.theme.heading),
  });

  if (selected === null) {
    text(
      frame,
      inner.x + 1,
      inner.y,
      truncate(
        'All waiting approvals, questions, and completions are resolved. Press Esc or t for Overview.',
        Math.max(0, inner.columns - 2)
      ),
      frame.theme.muted,
      inner
    );
    return;
  }

  const padded = inset(inner, [0, 1]);
  if (padded.rows < 4 || padded.columns < 8) {
    return;
  }

  const [askerRect, digestRect, summaryRect, bodyRect] = split(
    padded,
    'rows',
    [1, 1, 1, -1],
    0
  );
  if (
    askerRect === undefined ||
    digestRect === undefined ||
    summaryRect === undefined ||
    bodyRect === undefined
  ) {
    return;
  }

  const genLabel =
    selected.targetGeneration === null
      ? 'none'
      : String(selected.targetGeneration);
  const blockPart =
    selected.blockId === null ? '' : ` · block:${selected.blockId}`;
  const askerLine = `From: ${selected.agentLabel} (${selected.provider}) · id:${selected.agentId} · gen:${genLabel}${blockPart}`;
  text(
    frame,
    askerRect.x,
    askerRect.y,
    truncate(askerLine, askerRect.columns),
    frame.theme.muted,
    askerRect
  );

  const pinTag = selected.requiresDigestPin ? ' [PINNED]' : '';
  const digestLine = `Digest: sha256:${selected.contentDigest.slice(0, 16)}${pinTag} · impact:${String(selected.impact)}`;
  text(
    frame,
    digestRect.x,
    digestRect.y,
    truncate(digestLine, digestRect.columns),
    frame.theme.info,
    digestRect
  );

  text(
    frame,
    summaryRect.x,
    summaryRect.y,
    truncate(
      revealFormatCharacters(`Summary: ${selected.summary}`),
      summaryRect.columns
    ),
    mergeStyles(frame.theme.heading, { bold: true }),
    summaryRect
  );

  const wrapWidth = Math.max(1, bodyRect.columns - 1);
  const detailLines = buildAttentionDetailLines(selected).flatMap((line) =>
    wrapLine(frame, line, wrapWidth)
  );

  ScrollArea.Root(
    frame,
    {
      anchor: 'top',
      id: `attention-detail-${selected.id}`,
      label: 'Attention details',
      lines: detailLines,
      stickToEnd: false,
      tabIndex: -1,
    },
    (scrollRoot) => {
      onRegisterDetailScroll?.((key) => scrollRoot.api.scroll(key));
      ScrollArea.Viewport(scrollRoot, bodyRect);
    }
  );
};

const attentionFooterHints = (selected: AttentionQueueItem | null): string => {
  if (selected === null) {
    return 'Esc/t:overview  r:refresh  q:quit';
  }
  if (selected.kind === 'approval') {
    return 'a:approve  [/]:scroll  f/Enter:float  s:skip  j/k:move  Esc/t:overview  q:quit';
  }
  if (selected.kind === 'question') {
    return '1-9:answer  [/]:scroll  f/Enter:float  s:skip  j/k:move  Esc/t:overview  q:quit';
  }
  return 'c:confirm  [/]:scroll  f/Enter:float  s:skip  j/k:move  Esc/t:overview  q:quit';
};

const drawAttentionFooterBar = (
  frame: Frame,
  rect: Rect,
  state: DashboardState
): void => {
  const hints = attentionFooterHints(getSelectedAttentionItem(state));
  const content =
    state.statusMessage === null
      ? hints
      : `${state.statusMessage}  │  ${hints}`;
  text(
    frame,
    rect.x + 1,
    rect.y,
    truncate(content, Math.max(0, rect.columns - 2)),
    state.statusMessage === null ? frame.theme.muted : frame.theme.info,
    rect
  );
};

/** Draws the full-screen Attention Queue triage view inside `tui`. */
export const drawAttentionView = (
  frame: Frame,
  state: DashboardState,
  layout: DashboardLayoutInfo,
  callbacks: AttentionViewCallbacks,
  onRegisterDetailScroll?: (handler: (key: Key) => boolean) => void
): void => {
  const rowSizes = state.attentionBanner === null ? [1, -1, 1] : [1, 1, -1, 1];
  const [headerRect, secondRect, thirdRect, fourthRect] = split(
    frame.rect,
    'rows',
    rowSizes,
    0
  );
  const bannerRect = state.attentionBanner === null ? undefined : secondRect;
  const bodyRect = state.attentionBanner === null ? secondRect : thirdRect;
  const footerRect = state.attentionBanner === null ? thirdRect : fourthRect;

  if (
    headerRect === undefined ||
    bodyRect === undefined ||
    footerRect === undefined
  ) {
    return;
  }

  drawAttentionHeaderBar(frame, headerRect, state);

  if (state.attentionBanner !== null && bannerRect !== undefined) {
    drawAttentionBannerBar(frame, bannerRect, state.attentionBanner);
  }

  if (layout.singlePane) {
    drawAttentionDetailPane(
      frame,
      bodyRect,
      state,
      true,
      onRegisterDetailScroll
    );
  } else {
    const proportions = layout.size === 'wide' ? [-4, -6] : [-1, -1];
    const [listRect, detailRect] = split(bodyRect, 'columns', proportions, 1);
    if (listRect !== undefined && detailRect !== undefined) {
      drawAttentionListPane(frame, listRect, state, callbacks);
      drawAttentionDetailPane(
        frame,
        detailRect,
        state,
        false,
        onRegisterDetailScroll
      );
    }
  }

  drawAttentionFooterBar(frame, footerRect, state);
};

const syntheticScrollKey = (
  name: 'down' | 'end' | 'home' | 'pagedown' | 'pageup' | 'up'
): Key => ({
  alone: true,
  alt: false,
  base: name,
  ctrl: false,
  event: 'press',
  name,
  shift: false,
  text: '',
});

const SCROLL_CHAR_MAP: Readonly<
  Record<string, 'down' | 'end' | 'home' | 'pagedown' | 'pageup' | 'up'>
> = {
  G: 'end',
  '[': 'up',
  ']': 'down',
  d: 'pagedown',
  g: 'home',
  u: 'pageup',
};

const SCROLL_KEY_NAMES = new Set(['end', 'home', 'pagedown', 'pageup']);

const handleAttentionCharKey = (
  char: string,
  frame: Frame,
  callbacks: AttentionViewCallbacks,
  scrollDetail?: (key: Key) => boolean
): boolean => {
  if (char >= '1' && char <= '9') {
    callbacks.onAnswerAttention(Number.parseInt(char, 10));
    return true;
  }
  const scrollTarget = SCROLL_CHAR_MAP[char];
  if (scrollTarget !== undefined) {
    return scrollDetail?.(syntheticScrollKey(scrollTarget)) ?? false;
  }
  const lower = char.toLowerCase();
  if (lower === 'q') {
    callbacks.onQuit();
    return true;
  }
  if (lower === 't' || char === '!') {
    callbacks.onCloseAttention();
    frame.focus('agents-roster');
    return true;
  }
  if (char === 'j' || char === 'k') {
    callbacks.onMoveAttention(char === 'j' ? 1 : -1);
    return true;
  }
  const actionMap: Readonly<Record<string, () => void>> = {
    a: callbacks.onApproveAttention,
    c: callbacks.onConfirmAttention,
    f: callbacks.onSurfaceAttentionWorker,
    r: callbacks.onRefresh,
    s: callbacks.onSkipAttention,
  };
  const handler = actionMap[lower];
  if (handler !== undefined) {
    handler();
    return true;
  }
  return false;
};

/** Handles single-keystroke triage inputs when Attention Queue view is active. */
export const handleAttentionKey = (
  key: Key,
  frame: Frame,
  callbacks: AttentionViewCallbacks,
  scrollDetail?: (key: Key) => boolean
): boolean => {
  if (key.name === 'escape') {
    callbacks.onCloseAttention();
    frame.focus('agents-roster');
    return true;
  }
  if (SCROLL_KEY_NAMES.has(key.name)) {
    return scrollDetail?.(key) ?? false;
  }
  if (key.ctrl || key.alt) {
    return false;
  }
  if (key.name === 'enter') {
    callbacks.onSurfaceAttentionWorker();
    return true;
  }
  if (key.name === 'down' || key.name === 'up') {
    callbacks.onMoveAttention(key.name === 'down' ? 1 : -1);
    return true;
  }
  if (key.name === 'char' && key.alone) {
    return handleAttentionCharKey(key.text, frame, callbacks, scrollDetail);
  }
  return false;
};
