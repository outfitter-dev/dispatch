import { InternalError, Result } from '@ontrails/core';
import { surface } from '@ontrails/vercel-tui';
import type {
  AppAgent,
  TerminalInput,
  TerminalOutput,
  TuiAppBindings,
} from '@ontrails/vercel-tui';
import type { SignalName } from 'tui';

import { app, trailsOverlays } from '../app.js';
import { localOperatorPermit } from '../permits.js';
import {
  attachOutput,
  runtimeAgentAttach,
} from '../trails/rex-block-lifecycle.js';
import { resolveDispatchDbPath } from './data-source.js';
import { createDashboardViewOptions } from './renderer.js';
import type { DashboardViewCallbacks } from './renderer.js';
import { createDashboardSession } from './session.js';
import type { AttachOwnedBlock, DashboardSessionOptions } from './session.js';

export type RunDashboardTuiOptions = Readonly<
  Omit<DashboardSessionOptions, 'attachOwnedBlock'> & {
    agent?: AppAgent;
    /** The store that trails run from the dashboard use. */
    dbPath?: string;
    input?: TerminalInput;
    onClose?: () => void;
    output?: TerminalOutput;
    pollIntervalMs?: number;
    /** Resolves to a one-line update notice, or null when there is none. */
    updateNotice?: Promise<string | null>;
  }
>;

const attachThrough =
  (current: () => TuiAppBindings | null): AttachOwnedBlock =>
  async (input) => {
    const action = current()?.actions.get(runtimeAgentAttach.id);
    if (action === undefined) {
      return Result.err(new InternalError('The dashboard is not running'));
    }
    const attached = await action.invoke({
      ...input,
      focus: true,
      layerState: 'toggle',
    });
    return attached.map((receipt) => attachOutput.parse(receipt));
  };

/**
 * Runs the Dispatch dashboard as the `tui` surface of the Dispatch topo until
 * the operator quits, and resolves once its resources are drained. It names
 * the signal that ended it, if one did: `tui` then ends the process itself,
 * with that signal's code.
 */
export const runDashboardTui = async (
  options: RunDashboardTuiOptions
): Promise<Result<SignalName | null, Error>> => {
  const env = options.env ?? process.env;
  let bindings: TuiAppBindings | null = null;
  let redraw: (() => void) | null = null;
  let closed = false;
  let endedBy: SignalName | null = null;

  const session = createDashboardSession(
    {
      ...options,
      attachOwnedBlock: attachThrough(() => bindings),
      oscOutput: options.oscOutput ?? options.output,
    },
    () => redraw?.()
  );

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    session.emitShutdownOsc();
    options.onClose?.();
  };

  const callbacks: DashboardViewCallbacks = {
    ...session.callbacks,
    onQuit: () => {
      bindings?.stop();
    },
  };
  const { keys, mouse, view } = createDashboardViewOptions(callbacks);

  /** The first frame starts the polling, which the surface stops at teardown. */
  const start = (mounted: TuiAppBindings, invalidate: () => void): void => {
    bindings = mounted;
    redraw = invalidate;
    mounted
      .createReadController(
        {
          load: session.refresh,
          pollIntervalMs: Math.max(100, options.pollIntervalMs ?? 1000),
        },
        { invalidate }
      )
      .start();
  };

  const showUpdateNotice = async (): Promise<void> => {
    const notice = await options.updateNotice;
    if (notice && !closed) {
      session.notify(notice);
    }
  };

  session.emitStartupOsc();
  void showUpdateNotice();
  const ran = await surface(app, {
    agent: options.agent,
    context: {
      cwd: options.cwd ?? process.cwd(),
      env: {
        ...env,
        DISPATCH_NEXT_DB: resolveDispatchDbPath(options.dbPath, env),
      },
    },
    include: [runtimeAgentAttach.id],
    input: options.input,
    keys,
    mouse,
    onSignal: (signal) => {
      endedBy = signal;
      close();
    },
    output: options.output,
    overlays: trailsOverlays,
    permit: localOperatorPermit('dispatch-tui'),
    view: (frame, mounted) => {
      if (bindings === null) {
        start(mounted, frame.redraw);
      }
      view(frame);
    },
  });
  close();
  return ran.map(() => endedBy);
};
