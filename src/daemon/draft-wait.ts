export const DEFAULT_DRAFT_QUIET_WINDOW_MS = 1500;
export const DEFAULT_MAX_DRAFT_DEFER_MS = 10_000;

export type DraftWaitDecision = Readonly<{
  allow: boolean;
  reason:
    | 'human_draft_active'
    | 'max_defer_elapsed'
    | 'not_attached'
    | 'quiet_window_elapsed';
  retryAfterMs: number;
}>;

export type DraftProbeInput = Readonly<{
  attached: boolean;
  blockId: string | null;
  nowMs?: number;
  screenTail?: string | null;
}>;

interface BlockDraftState {
  firstDeferAt: number | null;
  lastActivityAt: number | null;
  lastScreenTail: string | null;
}

const normalizeTail = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) {
    return null;
  }
  const lines = value
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  // Track the bottom prompt area (last 3 non-empty lines) so scrolling logs
  // higher up do not look like an active human draft unless the prompt changed.
  return lines.slice(-3).join('\n');
};

/**
 * Tracks recent operator typing / prompt-line mutations in attached Rex panes
 * so automatic Codex queue delivery waits for a short quiet window before
 * injecting a message.
 */
export class HumanDraftWaitGuard {
  private readonly maxDeferMs: number;
  private readonly quietWindowMs: number;
  private readonly states = new Map<string, BlockDraftState>();

  constructor(
    options: Readonly<{
      maxDeferMs?: number;
      quietWindowMs?: number;
    }> = {}
  ) {
    this.quietWindowMs = Math.max(
      0,
      options.quietWindowMs ?? DEFAULT_DRAFT_QUIET_WINDOW_MS
    );
    this.maxDeferMs = Math.max(
      this.quietWindowMs,
      options.maxDeferMs ?? DEFAULT_MAX_DRAFT_DEFER_MS
    );
  }

  recordOperatorActivity(blockId: string, nowMs = Date.now()): void {
    const current = this.states.get(blockId) ?? {
      firstDeferAt: null,
      lastActivityAt: null,
      lastScreenTail: null,
    };
    current.lastActivityAt = nowMs;
    current.firstDeferAt ??= nowMs;
    this.states.set(blockId, current);
  }

  clearBlock(blockId: string): void {
    this.states.delete(blockId);
  }

  evaluate(input: DraftProbeInput): DraftWaitDecision {
    if (!input.attached || input.blockId === null || this.quietWindowMs === 0) {
      return { allow: true, reason: 'not_attached', retryAfterMs: 0 };
    }
    const nowMs = input.nowMs ?? Date.now();
    const state = this.states.get(input.blockId) ?? {
      firstDeferAt: null,
      lastActivityAt: null,
      lastScreenTail: null,
    };
    const nextTail = normalizeTail(input.screenTail);
    const isInitialSample =
      state.lastScreenTail === null && state.lastActivityAt === null;
    if (isInitialSample) {
      // Conservatively establish one quiet window on the first observation of
      // an attached pane so typing already in progress is never interrupted.
      state.lastActivityAt = nowMs;
      state.firstDeferAt = nowMs;
    } else if (
      nextTail !== null &&
      state.lastScreenTail !== null &&
      nextTail !== state.lastScreenTail
    ) {
      state.lastActivityAt = nowMs;
      state.firstDeferAt ??= nowMs;
    }
    if (nextTail !== null) {
      state.lastScreenTail = nextTail;
    }
    this.states.set(input.blockId, state);

    if (state.lastActivityAt === null) {
      return { allow: true, reason: 'quiet_window_elapsed', retryAfterMs: 0 };
    }
    const quietElapsed = nowMs - state.lastActivityAt;
    if (quietElapsed >= this.quietWindowMs) {
      state.firstDeferAt = null;
      return { allow: true, reason: 'quiet_window_elapsed', retryAfterMs: 0 };
    }
    const deferElapsed =
      state.firstDeferAt === null ? 0 : nowMs - state.firstDeferAt;
    if (deferElapsed >= this.maxDeferMs) {
      state.firstDeferAt = null;
      return { allow: true, reason: 'max_defer_elapsed', retryAfterMs: 0 };
    }
    return {
      allow: false,
      reason: 'human_draft_active',
      retryAfterMs: Math.max(1, this.quietWindowMs - quietElapsed),
    };
  }
}
