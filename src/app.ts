import { surfaceOverlay, topo } from '@ontrails/core';
import { z } from 'zod';

import * as providerArchiveResources from './providers/archive.js';
import * as identityResources from './services/identity.js';
import * as agentAdmin from './trails/agent-admin.js';
import * as agentArchive from './trails/agent-archive.js';
import * as agentRead from './trails/agent-read.js';
import * as agentStop from './trails/agent-stop.js';
import * as antigravity from './trails/antigravity.js';
import * as claudeProject from './trails/claude-project.js';
import * as codexStart from './trails/codex-start.js';
import * as eventRead from './trails/event-read.js';
import * as eventWait from './trails/event-wait.js';
import * as history from './trails/history.js';
import * as managedLaunch from './trails/managed-launch.js';
import * as managedReconcile from './trails/managed-reconcile.js';
import * as messageDeliver from './trails/message-deliver.js';
import * as observationImport from './trails/observation-import.js';
import { operatorMessagingTrails } from './trails/operator-messaging.js';
import * as rexActivity from './trails/rex-activity.js';
import * as rexBlockLifecycle from './trails/rex-block-lifecycle.js';
import * as runtimeAdmin from './trails/runtime-admin.js';
import * as sessionNotify from './trails/session-notify.js';
import * as hostAdmin from './trails/host-admin.js';
import * as systemStatus from './trails/system-status.js';
import * as systemUpdate from './trails/system-update.js';
import * as systemUsage from './trails/system-usage.js';
import * as systemVersions from './trails/system-versions.js';
import { usageReaderResource } from './usage/reader.js';
import { agentRestartResource } from './runtime/rex-agent-restart.js';
import { cliVersionsResource } from './versions/inventory.js';
import { cliUpdaterResource } from './versions/updater.js';

export const app = topo(
  'dispatch-next',
  systemStatus,
  systemUpdate,
  systemUsage,
  systemVersions,
  {
    agentRestartResource,
    cliUpdaterResource,
    cliVersionsResource,
    usageReaderResource,
  },
  identityResources,
  providerArchiveResources,
  agentRead,
  agentArchive,
  eventRead,
  eventWait,
  history,
  observationImport,
  agentAdmin,
  antigravity,
  hostAdmin,
  runtimeAdmin,
  sessionNotify,
  rexActivity,
  rexBlockLifecycle,
  codexStart,
  claudeProject,
  agentStop,
  managedLaunch,
  managedReconcile,
  messageDeliver,
  operatorMessagingTrails
);

export const trailsOverlays = [
  {
    derive: () => ({
      scaffoldVersion: '0.2.4',
      schemaVersion: 1,
      template: 'custom',
    }),
    namespace: 'scaffold',
    schema: z.object({
      scaffoldVersion: z.string(),
      schemaVersion: z.literal(1),
      template: z.literal('custom'),
    }),
  },
  surfaceOverlay({
    cli: {
      archive: 'agent.archive',
      attach: 'runtime.agent.attach',
      detach: 'runtime.agent.detach',
      focus: 'runtime.agent.focus',
      get: 'agent.show',
      list: 'agent.list',
      send: 'message.send',
      stop: 'runtime.agent.stop',
      tail: 'runtime.agent.output',
      unarchive: 'agent.unarchive',
      update: 'system.update',
      usage: 'system.usage',
      versions: 'system.versions',
      watch: 'event.wait',
    },
  }),
];
