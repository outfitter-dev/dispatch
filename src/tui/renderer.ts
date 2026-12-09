import {
  drawBox,
  inset,
  Listbox,
  matchesShortcut,
  mergeStyles,
  paint,
  ScrollArea,
  split,
  surfaceOf,
  Tabs,
  text,
  truncate,
} from 'tui';
import type { AppOptions, Frame, Key, Rect, StyleInput } from 'tui';

import { drawAttentionView, handleAttentionKey } from './attention-renderer.js';
import type { AttentionViewCallbacks } from './attention-renderer.js';
import {
  DASHBOARD_GROUP_LABELS,
  DASHBOARD_GROUP_ORDER,
  getSelectedAgent,
} from './dashboard-state.js';
import type {
  DashboardAgentView,
  DashboardDetailTab,
  DashboardGroupId,
  DashboardState,
} from './dashboard-state.js';

export type DashboardLayoutSize = 'compact' | 'medium' | 'wide';
export type CompactPane = 'detail' | 'list';

export const WIDE_BREAKPOINT = 100;
export const MEDIUM_BREAKPOINT = 72;

export type DashboardLayoutInfo = Readonly<{
  singlePane: boolean;
  size: DashboardLayoutSize;
}>;

export const computeDashboardLayout = (
  columns: number
): DashboardLayoutInfo => {
  let size: DashboardLayoutSize = 'compact';
  if (columns >= WIDE_BREAKPOINT) {
    size = 'wide';
  } else if (columns >= MEDIUM_BREAKPOINT) {
    size = 'medium';
  }
  return {
    singlePane: size === 'compact',
    size,
  };
};

type NavHandler = (key: Key) => boolean;

const focusedRootOf = (frame: Frame): string => {
  const { focused } = frame;
  if (!focused) {
    return '';
  }
  const slash = focused.indexOf('/');
  return slash === -1 ? focused : focused.slice(0, slash);
};

const isRootFocused = (frame: Frame, id: string): boolean =>
  focusedRootOf(frame) === id;

class FocusNavRegistry {
  private readonly handlers = new Map<string, NavHandler>();

  reset(): void {
    this.handlers.clear();
  }

  register(id: string, handler: NavHandler): void {
    this.handlers.set(id, handler);
  }

  dispatch(
    frame: Frame,
    name: 'down' | 'end' | 'home' | 'up',
    fallbackRoot?: string
  ): boolean {
    const root = focusedRootOf(frame);
    const handler =
      (root ? this.handlers.get(root) : undefined) ??
      (fallbackRoot ? this.handlers.get(fallbackRoot) : undefined);
    if (handler === undefined) {
      return false;
    }
    const synthetic: Key = {
      alone: true,
      alt: false,
      base: name,
      ctrl: false,
      event: 'press',
      name,
      shift: false,
      text: '',
    };
    return handler(synthetic);
  }
}

export type DashboardViewCallbacks = AttentionViewCallbacks &
  Readonly<{
    getState: () => DashboardState;
    onHighlightAgent: (agentId: string) => void;
    onOpenAttention: () => void;
    onSelectDetailTab: (tab: DashboardDetailTab) => void;
    onSurfaceFloat: (agentId?: string) => void;
    onSurfaceSplit: (agentId?: string) => void;
    onToggleDetailTab: () => void;
  }>;

type RosterRow =
  | Readonly<{ count: number; groupId: DashboardGroupId; kind: 'header' }>
  | Readonly<{ agent: DashboardAgentView; kind: 'agent' }>;

const paneBorderStyle = (frame: Frame, focused: boolean): number =>
  frame.styles.style(focused ? frame.theme.focusBorder : frame.theme.border);

const paneTitleStyle = (frame: Frame, focused: boolean): number =>
  frame.styles.style(focused ? frame.theme.heading : frame.theme.muted);

const groupHeaderStyle = (
  frame: Frame,
  groupId: DashboardGroupId
): StyleInput => {
  switch (groupId) {
    case 'needs_you': {
      return mergeStyles(frame.theme.destructive, { bold: true });
    }
    case 'working': {
      return mergeStyles(frame.theme.warning, { bold: true });
    }
    case 'done': {
      return mergeStyles(frame.theme.success, { bold: true });
    }
    case 'idle': {
      return frame.theme.muted;
    }
    default: {
      return frame.theme.muted;
    }
  }
};

const formatAgentBadge = (agent: DashboardAgentView): string => {
  if (agent.state === 'blocked') {
    return agent.attention === null
      ? '[BLOCKED]'
      : `[BLOCKED:${agent.attention}]`;
  }
  if (agent.state === 'error') {
    return '[ERROR]';
  }
  if (agent.state === 'working') {
    return agent.progress === null
      ? '[WORK]'
      : `[WORK ${String(agent.progress)}%]`;
  }
  if (agent.unseenCompletion) {
    return '[DONE*]';
  }
  if (agent.state === 'exited') {
    return '[EXITED]';
  }
  return '[IDLE]';
};

const badgeStyle = (frame: Frame, agent: DashboardAgentView): StyleInput => {
  if (agent.state === 'blocked' || agent.state === 'error') {
    return mergeStyles(frame.theme.destructive, { bold: true });
  }
  if (agent.state === 'working') {
    return frame.theme.warning;
  }
  if (agent.unseenCompletion) {
    return mergeStyles(frame.theme.success, { bold: true });
  }
  return frame.theme.muted;
};

const buildRosterRows = (state: DashboardState): RosterRow[] => {
  const rows: RosterRow[] = [];
  for (const groupId of DASHBOARD_GROUP_ORDER) {
    const groupAgents = state.groups[groupId];
    if (groupAgents.length === 0) {
      continue;
    }
    rows.push({ count: groupAgents.length, groupId, kind: 'header' });
    for (const agent of groupAgents) {
      rows.push({ agent, kind: 'agent' });
    }
  }
  return rows;
};

const computeWindowOffset = (
  rows: readonly RosterRow[],
  selectedAgentId: string | null,
  viewportRows: number
): number => {
  if (rows.length <= viewportRows || viewportRows <= 0) {
    return 0;
  }
  const selectedRowIndex = rows.findIndex(
    (row) => row.kind === 'agent' && row.agent.id === selectedAgentId
  );
  if (selectedRowIndex === -1 || selectedRowIndex < viewportRows) {
    return 0;
  }
  return Math.min(
    Math.max(0, rows.length - viewportRows),
    Math.max(0, selectedRowIndex - viewportRows + 2)
  );
};

const drawHeaderBar = (
  frame: Frame,
  rect: Rect,
  state: DashboardState
): void => {
  paint(frame, rect, surfaceOf(frame.theme, null) ?? {});
  const counts = [
    `Needs you:${String(state.groups.needs_you.length)}`,
    `Working:${String(state.groups.working.length)}`,
    `Done:${String(state.groups.done.length)}`,
    `Idle:${String(state.groups.idle.length)}`,
    ...(state.attentionItems.length > 0
      ? [`Queue:${String(state.attentionItems.length)}`]
      : []),
  ].join('  ');
  const refreshed =
    state.lastRefreshedAt === null
      ? ''
      : `  @${state.lastRefreshedAt.slice(11, 19) || state.lastRefreshedAt}`;
  const title = 'Dispatch Overview';
  text(
    frame,
    rect.x + 1,
    rect.y,
    truncate(title, Math.max(0, rect.columns - 2)),
    mergeStyles(frame.theme.primary, { bold: true }),
    rect
  );
  const summaryX = rect.x + title.length + 3;
  const remainingWidth = rect.columns - (title.length + 4);
  if (remainingWidth > 0) {
    text(
      frame,
      summaryX,
      rect.y,
      truncate(`${counts}${refreshed}`, remainingWidth),
      frame.theme.info,
      rect
    );
  }
};

const footerHintsFor = (compact: boolean, compactPane: CompactPane): string => {
  if (!compact) {
    return '!/t:queue  j/k:select  Enter/f:float  s:split  Tab:logs/artifacts  r:refresh  q:quit';
  }
  return compactPane === 'detail'
    ? '!/t:queue  Esc:list  Tab:logs/artifacts  f:float  s:split  r:refresh  q:quit'
    : '!/t:queue  j/k:select  Enter/f:float  s:split  d:detail  Tab:tab  r:refresh  q:quit';
};

const drawFooterBar = (
  frame: Frame,
  rect: Rect,
  state: DashboardState,
  compact: boolean,
  compactPane: CompactPane
): void => {
  const baseHints = footerHintsFor(compact, compactPane);
  const content =
    state.statusMessage === null
      ? baseHints
      : `${state.statusMessage}  │  ${baseHints}`;
  text(
    frame,
    rect.x + 1,
    rect.y,
    truncate(content, Math.max(0, rect.columns - 2)),
    state.statusMessage === null ? frame.theme.muted : frame.theme.info,
    rect
  );
};

const drawRosterPane = (
  frame: Frame,
  rect: Rect,
  state: DashboardState,
  nav: FocusNavRegistry,
  callbacks: DashboardViewCallbacks,
  compact: boolean
): void => {
  const focused = isRootFocused(frame, 'agents-roster');
  const title = truncate(
    `Agents (${String(state.orderedAgents.length)})${compact ? ' · Enter float · d detail' : ''}`,
    Math.max(8, rect.columns - 4)
  );
  const inner = drawBox(frame.cells, rect, {
    border: 'rounded',
    style: paneBorderStyle(frame, focused),
    title,
    titleStyle: paneTitleStyle(frame, focused),
  });

  if (state.orderedAgents.length === 0) {
    text(
      frame,
      inner.x + 1,
      inner.y,
      truncate(
        'No managed or observed agents yet.',
        Math.max(0, inner.columns - 2)
      ),
      frame.theme.muted,
      inner
    );
    return;
  }

  const rows = buildRosterRows(state);
  const listItems = state.orderedAgents.map((agent) => ({
    label: `${agent.label} (${agent.provider}) ${formatAgentBadge(agent)}`,
    value: agent.id,
  }));

  Listbox.Root(
    frame,
    {
      defaultHighlighted: state.selectedAgentId ?? state.orderedAgents[0]?.id,
      highlighted: state.selectedAgentId ?? '',
      id: 'agents-roster',
      items: listItems,
      label: 'Agents',
      onHighlight: (value) => {
        callbacks.onHighlightAgent(value);
      },
      onValueChange: (value) => {
        callbacks.onSurfaceFloat(value);
      },
      tabIndex: -1,
      typeahead: false,
      value: state.selectedAgentId ?? '',
    },
    (root) => {
      nav.register('agents-roster', (key) => root.api.navigate(key));
      Listbox.Content(root, inner, (part) => {
        const viewport = part.rect;
        const offset = computeWindowOffset(
          rows,
          state.selectedAgentId,
          viewport.rows
        );
        const visibleRows = rows.slice(offset, offset + viewport.rows);

        for (let rowIndex = 0; rowIndex < visibleRows.length; rowIndex += 1) {
          const row = visibleRows[rowIndex];
          if (row === undefined) {
            continue;
          }
          const rowRect: Rect = {
            columns: viewport.columns,
            rows: 1,
            x: viewport.x,
            y: viewport.y + rowIndex,
          };

          if (row.kind === 'header') {
            const heading = `${DASHBOARD_GROUP_LABELS[row.groupId]} (${String(row.count)})`;
            text(
              frame,
              rowRect.x + 1,
              rowRect.y,
              truncate(heading, Math.max(0, rowRect.columns - 2)),
              groupHeaderStyle(frame, row.groupId),
              rowRect
            );
            continue;
          }

          const { agent } = row;
          const originTag = agent.origin === 'managed' ? 'M' : 'O';
          const badge = formatAgentBadge(agent);
          const itemLabel = `${agent.label} (${agent.provider}/${originTag}) ${badge}`;

          Listbox.Item(
            root,
            rowRect,
            (itemPart) => {
              const isHighlighted = root.api.current() === agent.id;
              let rowStyle: StyleInput = {};
              if (isHighlighted) {
                rowStyle = itemPart.focusWithin
                  ? frame.theme.highlight
                  : (surfaceOf(frame.theme, null) ?? frame.theme.selected);
              }
              paint(frame, itemPart.rect, rowStyle);
              const pointer = isHighlighted ? '>' : ' ';
              const leftText = `${pointer} ${agent.label} (${agent.provider}/${originTag})`;
              const maxLeft = Math.max(
                4,
                itemPart.rect.columns - badge.length - 3
              );
              const drawnLeft = truncate(leftText, maxLeft);
              text(
                frame,
                itemPart.rect.x + 1,
                itemPart.rect.y,
                drawnLeft,
                isHighlighted ? rowStyle : {},
                itemPart.rect
              );
              const badgeX =
                itemPart.rect.x +
                Math.max(
                  drawnLeft.length + 2,
                  itemPart.rect.columns - badge.length - 1
                );
              if (badgeX < itemPart.rect.x + itemPart.rect.columns) {
                text(
                  frame,
                  badgeX,
                  itemPart.rect.y,
                  truncate(
                    badge,
                    Math.max(
                      0,
                      itemPart.rect.x + itemPart.rect.columns - badgeX
                    )
                  ),
                  isHighlighted
                    ? mergeStyles(rowStyle, badgeStyle(frame, agent))
                    : badgeStyle(frame, agent),
                  itemPart.rect
                );
              }
            },
            { label: itemLabel, value: agent.id }
          );
        }
      });
    }
  );
};

const buildDetailLines = (
  selected: DashboardAgentView,
  detailTab: DashboardDetailTab
): string[] => {
  if (detailTab === 'logs') {
    if (selected.logs.length === 0) {
      return ['No recent events or messages.'];
    }
    return selected.logs.map((entry) => {
      const prefix = entry.kind === 'message' ? 'msg' : 'evt';
      const stamp = entry.timestamp.slice(11, 19) || entry.timestamp;
      return `[${stamp}] ${prefix}: ${entry.summary}`;
    });
  }
  if (selected.artifacts.length === 0) {
    return ['No PRs, Linear issues, Outpost threads, or files.'];
  }
  return selected.artifacts.map((artifact) => {
    const tag = artifact.kind.toUpperCase();
    const suffix = artifact.url === null ? '' : ` -> ${artifact.url}`;
    return `[${tag}] ${artifact.label}${suffix}`;
  });
};

const detailScrollId = (state: DashboardState): string => {
  const selected = getSelectedAgent(state);
  return selected === null
    ? 'agent-detail-empty'
    : `agent-detail-${selected.id}`;
};

const drawDetailPane = (
  frame: Frame,
  rect: Rect,
  state: DashboardState,
  nav: FocusNavRegistry,
  callbacks: DashboardViewCallbacks
): void => {
  const selected = getSelectedAgent(state);
  const scrollId = detailScrollId(state);
  const focused =
    isRootFocused(frame, scrollId) || isRootFocused(frame, 'detail-tabs');

  const boxTitle =
    selected === null
      ? 'Details'
      : truncate(
          `${selected.label} · ${selected.provider} (${selected.origin})`,
          Math.max(8, rect.columns - 4)
        );
  const inner = drawBox(frame.cells, rect, {
    border: 'rounded',
    style: paneBorderStyle(frame, focused),
    title: boxTitle,
    titleStyle: paneTitleStyle(frame, focused),
  });

  if (selected === null) {
    text(
      frame,
      inner.x + 1,
      inner.y,
      truncate(
        'Select an agent to inspect logs and artifacts.',
        Math.max(0, inner.columns - 2)
      ),
      frame.theme.muted,
      inner
    );
    return;
  }

  const padded = inset(inner, [0, 1]);
  if (padded.rows < 3 || padded.columns < 8) {
    return;
  }

  const [metaRect, tabsRect, bodyRect] = split(padded, 'rows', [1, 1, -1], 0);
  if (
    metaRect === undefined ||
    tabsRect === undefined ||
    bodyRect === undefined
  ) {
    return;
  }
  const metaParts = [
    selected.blockId === null ? 'block:none' : `block:${selected.blockId}`,
    selected.cwd === null ? null : `cwd:${selected.cwd}`,
  ].filter((part): part is string => part !== null);

  text(
    frame,
    metaRect.x,
    metaRect.y,
    truncate(metaParts.join('  '), metaRect.columns),
    frame.theme.muted,
    metaRect
  );

  const tabItems = [
    { label: `Logs (${String(selected.logs.length)})`, value: 'logs' },
    {
      label: `Artifacts (${String(selected.artifacts.length)})`,
      value: 'artifacts',
    },
  ];
  Tabs.Root(
    frame,
    {
      id: 'detail-tabs',
      items: tabItems,
      label: 'Detail view',
      onValueChange: (value) => {
        if (value === 'logs' || value === 'artifacts') {
          callbacks.onSelectDetailTab(value);
        }
      },
      tabIndex: -1,
      value: state.detailTab,
    },
    (tabsRoot) => {
      Tabs.List(tabsRoot, tabsRect);
    }
  );

  const detailLines = buildDetailLines(selected, state.detailTab);
  const clippedLines = detailLines.map((line) =>
    truncate(line, Math.max(1, bodyRect.columns - 1))
  );

  ScrollArea.Root(
    frame,
    {
      anchor: state.detailTab === 'logs' ? 'end' : 'top',
      id: scrollId,
      label: state.detailTab === 'logs' ? 'Agent logs' : 'Agent artifacts',
      lines: clippedLines,
      stickToEnd: state.detailTab === 'logs',
      tabIndex: -1,
    },
    (scrollRoot) => {
      nav.register(scrollId, (key) => scrollRoot.api.scroll(key));
      ScrollArea.Viewport(scrollRoot, bodyRect);
    }
  );
};

const handleCharKey = (
  char: string,
  frame: Frame,
  nav: FocusNavRegistry,
  callbacks: DashboardViewCallbacks,
  defaultNavFocus: string,
  toggleCompactPane: () => boolean
): boolean => {
  switch (char) {
    case 'q':
    case 'Q': {
      callbacks.onQuit();
      return true;
    }
    case 'j': {
      if (focusedRootOf(frame) !== defaultNavFocus) {
        frame.focus(defaultNavFocus);
      }
      return nav.dispatch(frame, 'down', defaultNavFocus);
    }
    case 'k': {
      if (focusedRootOf(frame) !== defaultNavFocus) {
        frame.focus(defaultNavFocus);
      }
      return nav.dispatch(frame, 'up', defaultNavFocus);
    }
    case 'g': {
      if (focusedRootOf(frame) !== defaultNavFocus) {
        frame.focus(defaultNavFocus);
      }
      return nav.dispatch(frame, 'home', defaultNavFocus);
    }
    case 'G': {
      if (focusedRootOf(frame) !== defaultNavFocus) {
        frame.focus(defaultNavFocus);
      }
      return nav.dispatch(frame, 'end', defaultNavFocus);
    }
    case 'f':
    case 'F': {
      callbacks.onSurfaceFloat();
      return true;
    }
    case 's':
    case 'S': {
      callbacks.onSurfaceSplit();
      return true;
    }
    case 'r':
    case 'R': {
      callbacks.onRefresh();
      return true;
    }
    case 'd':
    case 'D': {
      return toggleCompactPane();
    }
    case '!':
    case 't':
    case 'T': {
      callbacks.onOpenAttention();
      frame.focus('attention-queue');
      return true;
    }
    default: {
      return false;
    }
  }
};

/**
 * Builds Vercel Labs `tui` AppOptions (`view`, `keys`, `mouse`) for the live
 * Dispatch overview dashboard — shared by both `runApp` and `createTestApp`.
 */
export const createDashboardViewOptions = (
  callbacks: DashboardViewCallbacks
): Pick<AppOptions, 'keys' | 'mouse' | 'view'> => {
  const nav = new FocusNavRegistry();
  let compactPane: CompactPane = 'list';

  return {
    keys: (key, frame) => {
      if (matchesShortcut(key, 'ctrl+c')) {
        callbacks.onQuit();
        return true;
      }
      if (callbacks.getState().viewMode === 'attention') {
        return handleAttentionKey(key, frame, callbacks);
      }
      if (key.name === 'escape') {
        const layout = computeDashboardLayout(frame.rect.columns);
        if (layout.singlePane && compactPane === 'detail') {
          compactPane = 'list';
          frame.focus('agents-roster');
          return true;
        }
        return frame.focus('agents-roster');
      }
      if (key.name === 'tab' && !key.ctrl && !key.alt) {
        callbacks.onToggleDetailTab();
        return true;
      }
      if (key.name === 'enter' && !key.ctrl && !key.alt) {
        callbacks.onSurfaceFloat();
        return true;
      }
      if (key.name === 'char' && !key.ctrl && !key.alt && key.alone) {
        const layout = computeDashboardLayout(frame.rect.columns);
        const state = callbacks.getState();
        const detailFocusId = detailScrollId(state);
        const defaultNavFocus =
          layout.singlePane && compactPane === 'detail'
            ? detailFocusId
            : 'agents-roster';
        return handleCharKey(
          key.text,
          frame,
          nav,
          callbacks,
          defaultNavFocus,
          () => {
            if (!layout.singlePane) {
              return false;
            }
            compactPane = compactPane === 'list' ? 'detail' : 'list';
            frame.focus(
              compactPane === 'detail' ? detailFocusId : 'agents-roster'
            );
            return true;
          }
        );
      }
      return false;
    },
    mouse: { motion: false },
    view: (frame) => {
      nav.reset();
      const state = callbacks.getState();
      const layout = computeDashboardLayout(frame.rect.columns);
      if (state.viewMode === 'attention') {
        drawAttentionView(frame, state, layout, callbacks);
        return;
      }
      const [headerRect, bodyRect, footerRect] = split(
        frame.rect,
        'rows',
        [1, -1, 1],
        0
      );
      if (
        headerRect === undefined ||
        bodyRect === undefined ||
        footerRect === undefined
      ) {
        return;
      }

      drawHeaderBar(frame, headerRect, state);

      if (layout.singlePane) {
        if (compactPane === 'detail') {
          drawDetailPane(frame, bodyRect, state, nav, callbacks);
          const scrollId = detailScrollId(state);
          if (
            state.orderedAgents.length > 0 &&
            focusedRootOf(frame) !== scrollId
          ) {
            frame.focus(scrollId);
          }
        } else {
          drawRosterPane(frame, bodyRect, state, nav, callbacks, true);
        }
      } else {
        const proportions = layout.size === 'wide' ? [-4, -6] : [-1, -1];
        const [rosterRect, detailRect] = split(
          bodyRect,
          'columns',
          proportions,
          1
        );
        if (rosterRect !== undefined && detailRect !== undefined) {
          drawRosterPane(frame, rosterRect, state, nav, callbacks, false);
          drawDetailPane(frame, detailRect, state, nav, callbacks);
        }
      }

      drawFooterBar(frame, footerRect, state, layout.singlePane, compactPane);

      if (!frame.focused && state.orderedAgents.length > 0) {
        frame.focus('agents-roster');
      }
    },
  };
};
