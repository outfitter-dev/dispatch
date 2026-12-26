import { formatOsc7501, sanitizeOsc7501Id } from '@ontrails/tui';
import type { Osc7501AttentionKind, Osc7501State } from '@ontrails/tui';

export type { Osc7501AttentionKind } from '@ontrails/tui';

export type Osc7501ChildInput = Readonly<{
  attention: Osc7501AttentionKind | null;
  id: string;
  label?: string;
  msg?: string;
  progress?: number | null;
  state: Exclude<Osc7501State, 'clear'>;
}>;

const deriveRootState = (
  children: readonly Osc7501ChildInput[]
): Exclude<Osc7501State, 'clear'> => {
  // Keep root state working when siblings are actively working while child
  // records individually report blocked/error states so Rex surfaces both.
  if (children.some((child) => child.state === 'working')) {
    return 'working';
  }
  if (children.some((child) => child.state === 'blocked')) {
    return 'blocked';
  }
  if (children.some((child) => child.state === 'error')) {
    return 'error';
  }
  if (children.some((child) => child.state === 'done')) {
    return 'done';
  }
  return 'idle';
};

export type DashboardOsc7501Plan = Readonly<{
  activeChildIds: readonly string[];
  rootState: Exclude<Osc7501State, 'clear'>;
  sequences: readonly string[];
}>;

/**
 * Builds the root Dispatch OSC 7501 record plus hierarchical child records for
 * each managed/observed agent, clearing any previously emitted child IDs that
 * left the active roster.
 */
export const buildDashboardOsc7501 = (
  children: readonly Osc7501ChildInput[],
  previousChildIds: ReadonlySet<string> = new Set(),
  options: Readonly<{ app?: string; rootMessage?: string }> = {}
): DashboardOsc7501Plan => {
  const app = options.app ?? 'dispatch';
  const rootState = deriveRootState(children);
  const blockedChild = children.find((child) => child.state === 'blocked');
  const rootKind =
    rootState === 'blocked'
      ? (blockedChild?.attention ?? undefined)
      : undefined;

  const sequences: string[] = [
    formatOsc7501({
      app,
      kind: rootKind,
      message: options.rootMessage,
      state: rootState,
    }),
  ];

  const activeChildIds: string[] = [];
  const activeSet = new Set<string>();

  for (const child of children) {
    const sanitizedId = sanitizeOsc7501Id(child.id);
    if (activeSet.has(sanitizedId)) {
      continue;
    }
    activeSet.add(sanitizedId);
    activeChildIds.push(sanitizedId);
    sequences.push(
      formatOsc7501({
        id: sanitizedId,
        kind:
          child.state === 'blocked'
            ? (child.attention ?? undefined)
            : undefined,
        message: child.msg,
        progress: child.progress ?? undefined,
        state: child.state,
        title: child.label,
      })
    );
  }

  for (const previousId of previousChildIds) {
    if (!activeSet.has(previousId)) {
      sequences.push(formatOsc7501({ id: previousId, state: 'clear' }));
    }
  }

  return {
    activeChildIds,
    rootState,
    sequences,
  };
};
