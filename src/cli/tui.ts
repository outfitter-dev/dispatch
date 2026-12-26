import type { Result, TrailsError } from '@ontrails/core';

import type { IdentityStore } from '../store/identity/store.js';
import { openIdentityStoreScope } from '../services/identity.js';
import { openDispatchTab } from '../runtime/rex-dispatch-tab.js';
import {
  findRexWorkspaceBySession,
  getOwnedRexWorkspace,
} from '../runtime/rex-workspace.js';
import type { OwnedWorkspace } from '../runtime/rex-workspace.js';
import { readDispatchConfig, resolveWorkspaceSettings } from './config.js';
import type { DispatchConfig } from './config.js';
import { ensureLocalWorkspace, resolveLocalHostName } from './workspace.js';

export type TuiCommandPlan =
  | Readonly<{ exitCode: number; kind: 'done' }>
  | Readonly<{ args: readonly string[]; kind: 'run' }>;

const fail = (message: string): TuiCommandPlan => {
  process.stderr.write(`${message}\n`);
  return { exitCode: 1, kind: 'done' };
};

const ensuredWorkspace = async (
  identity: IdentityStore,
  config: DispatchConfig,
  env: NodeJS.ProcessEnv
): Promise<OwnedWorkspace | string> => {
  const ensured = await ensureLocalWorkspace(identity, {
    config,
    env,
    hostName: resolveLocalHostName(config, env),
    tuiTab: 'never',
  });
  if (ensured.isErr()) {
    return ensured.error.message;
  }
  if (ensured.value === null) {
    return 'No local Rex server was found for the Dispatch tab.';
  }
  const owned = getOwnedRexWorkspace(identity, ensured.value.hostId);
  return owned.isErr() ? owned.error.message : owned.value;
};

const showTab = (
  identity: IdentityStore,
  workspace: OwnedWorkspace
): Result<TuiCommandPlan, TrailsError> =>
  openDispatchTab(identity, workspace, { focus: true }).map((tab) => {
    process.stdout.write(
      tab.action === 'opened'
        ? `Opened the Dispatch tab in the Rex session "${workspace.sessionLabel}".\n`
        : `The Dispatch tab is already open in the Rex session "${workspace.sessionLabel}".\n`
    );
    return { exitCode: 0, kind: 'done' };
  });

/** `--tab`: opens the tab from any terminal, creating the session if needed. */
const openTab = async (env: NodeJS.ProcessEnv): Promise<TuiCommandPlan> => {
  const loaded = readDispatchConfig(env);
  if (loaded.isErr()) {
    return fail(loaded.error.message);
  }
  const opened = await openIdentityStoreScope({ cwd: process.cwd(), env });
  if (opened.isErr()) {
    return fail(opened.error.message);
  }
  try {
    const { identity } = opened.value;
    const workspace = await ensuredWorkspace(identity, loaded.value, env);
    if (typeof workspace === 'string') {
      return fail(workspace);
    }
    const shown = showTab(identity, workspace);
    return shown.isErr() ? fail(shown.error.message) : shown.value;
  } finally {
    await opened.value.drain();
  }
};

/**
 * Opens the tab when this terminal is a pane of the Dispatch session. Returns
 * null in any other session, or when the tab cannot open.
 */
const openTabFromSession = async (
  sessionId: string,
  env: NodeJS.ProcessEnv
): Promise<TuiCommandPlan | null> => {
  const settings = readDispatchConfig(env).map(resolveWorkspaceSettings);
  if (settings.isErr()) {
    return fail(settings.error.message);
  }
  if (settings.value.tuiTab === 'never') {
    return null;
  }
  const opened = await openIdentityStoreScope({ cwd: process.cwd(), env });
  if (opened.isErr()) {
    return null;
  }
  try {
    const { identity } = opened.value;
    const workspace = findRexWorkspaceBySession(identity, sessionId);
    const shown = workspace === null ? null : showTab(identity, workspace);
    return shown?.isOk() ? shown.value : null;
  } finally {
    await opened.value.drain();
  }
};

/**
 * Decides where `dispatch tui` runs. `--tab` opens the labeled tab in the
 * Dispatch session. A plain `dispatch tui` typed inside that session does the
 * same unless `workspace.tuiTab` is `never`. Everything else runs in place.
 */
export const planTuiCommand = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<TuiCommandPlan> => {
  const rest = args.filter((arg) => arg !== '--tab' && arg !== '--here');
  const [wantsTab, wantsHere] = [
    args.includes('--tab'),
    args.includes('--here'),
  ];
  if (wantsTab && wantsHere) {
    return fail('Use either --tab or --here, not both.');
  }
  if (wantsTab) {
    return rest.length === 0
      ? await openTab(env)
      : fail(
          `The Dispatch tab takes no other options (${rest.join(' ')}). Use --here to run the TUI with them in this terminal.`
        );
  }
  const plan =
    args.length === 0 && env.REX_SESSION
      ? await openTabFromSession(env.REX_SESSION, env)
      : null;
  return plan ?? { args: rest, kind: 'run' };
};
