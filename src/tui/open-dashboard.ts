import * as Trails from '@ontrails/core';

import { openDispatchTab } from '../runtime/rex-dispatch-tab.js';
import { findRexWorkspaceBySession } from '../runtime/rex-workspace.js';
import { openIdentityStore } from '../store/identity/store.js';
import { resolveDispatchDbPath } from './data-source.js';
import {
  isNoHostWindow,
  resolveDefaultDashboardCommand,
  toggleFloatingDashboard,
} from './floating-dashboard.js';
import type {
  ToggleFloatingDashboardInput,
  ToggleFloatingDashboardReceipt,
} from './floating-dashboard.js';

export type OpenDashboardReceipt =
  | ToggleFloatingDashboardReceipt
  | Readonly<{
      action: 'opened';
      blockId: string;
      layerId: null;
      layerState: null;
      sessionId: string;
      windowId: string;
    }>;

/** Opens the labeled tab when the session is the one Dispatch owns. */
const openOwnedTab = (
  input: ToggleFloatingDashboardInput,
  noWindow: Trails.TrailsError
): Trails.Result<OpenDashboardReceipt, Trails.TrailsError> => {
  const dbPath = resolveDispatchDbPath(input.dbPath);
  const opened = openIdentityStore(dbPath);
  if (opened.isErr()) {
    return opened;
  }
  const identity = opened.value;
  try {
    const workspace = findRexWorkspaceBySession(identity, input.sessionId);
    if (workspace === null || workspace.server !== input.server) {
      return Trails.Result.err(noWindow);
    }
    const command =
      input.command ??
      resolveDefaultDashboardCommand({
        dbPath,
        hostId: input.hostId ?? workspace.hostId,
        server: input.server,
        view: input.view,
      });
    return openDispatchTab(identity, workspace, { command, focus: true }).map(
      (tab) => ({
        action: 'opened',
        blockId: tab.blockId,
        layerId: null,
        layerState: null,
        sessionId: input.sessionId,
        windowId: tab.windowId,
      })
    );
  } finally {
    identity.close();
  }
};

/**
 * Toggles the floating Dashboard. The Dispatch session starts without a window
 * to float over, so there the Dashboard opens as the labeled tab instead.
 */
export const openDashboard = (
  input: ToggleFloatingDashboardInput
): Trails.Result<OpenDashboardReceipt, Trails.TrailsError> => {
  const toggled = toggleFloatingDashboard(input);
  return toggled.isErr() && isNoHostWindow(toggled.error)
    ? openOwnedTab(input, toggled.error)
    : toggled;
};
