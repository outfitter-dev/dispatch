import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import {
  managedReconciliationSchema,
  recentManagedClosures,
  reconcileManagedLaunches,
} from '../runtime/managed-reconcile.js';
import type { ManagedReconciliation } from '../runtime/managed-reconcile.js';
import { createRexManagedReconcileClient } from '../runtime/rex-managed-reconcile.js';
import { getOwnedRexWorkspace } from '../runtime/rex-workspace.js';
import { providerArchiveResource } from '../providers/archive.js';
import { reconcileProviderArchives } from '../runtime/conversation-archive.js';
import type { ProviderArchiveReconciliation } from '../runtime/conversation-archive.js';
import { identityStoreResource } from '../services/identity.js';
import { internalError } from '../store/identity/errors.js';
import { dispatchScopes } from '../permits.js';

const input = z.object({
  hostId: z
    .string()
    .regex(/^(ho|st)_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Exact host with an owned Rex workspace'),
  intervalMs: z
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(1000)
    .describe('Delay between bounded read-only Rex inventory sweeps'),
  sweeps: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(1)
    .describe('Number of sweeps, beginning immediately'),
});

const implementation = async (
  request: z.infer<typeof input>,
  context: Trails.TrailContext
): Promise<
  Trails.Result<
    Readonly<{
      providerArchives: ProviderArchiveReconciliation;
      recentClosures: readonly ManagedReconciliation[];
      sweeps: readonly Readonly<{
        sweep: number;
        results: readonly ManagedReconciliation[];
      }>[];
    }>,
    Trails.TrailsError
  >
> => {
  try {
    const identity = identityStoreResource.from(context);
    const workspace = getOwnedRexWorkspace(identity, request.hostId);
    if (workspace.isErr()) {
      return workspace;
    }
    const client = createRexManagedReconcileClient(workspace.value.server);
    const sweeps: {
      sweep: number;
      results: readonly ManagedReconciliation[];
    }[] = [];
    for (let index = 0; index < request.sweeps; index += 1) {
      context.abortSignal.throwIfAborted();
      if (index > 0) {
        await setTimeout(request.intervalMs, undefined, {
          signal: context.abortSignal,
        });
      }
      const result = reconcileManagedLaunches(identity, request.hostId, client);
      if (result.isErr()) {
        return result;
      }
      sweeps.push({ results: result.value, sweep: index + 1 });
    }
    // Archives whose provider sync is still pending or failed are retried
    // once per run, after the inventory sweeps.
    const providerArchives = await reconcileProviderArchives(
      identity,
      {
        env: context.env ?? {},
        registry: providerArchiveResource.from(context),
      },
      request.hostId
    );
    return Trails.Result.ok({
      providerArchives,
      recentClosures: recentManagedClosures(identity, request.hostId),
      sweeps,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not reconcile owned Rex launches', error)
    );
  }
};

export const runtimeWorkspaceReconcile = Trails.trail(
  'runtime.workspace.reconcile',
  {
    allowedSurfaces: ['cli'],
    description:
      'Reconcile owned launch lifecycle from fresh Rex inventory without closing panes, and retry unsettled provider archives',
    idempotent: true,
    implementation,
    input,
    intent: 'write',
    output: z.object({
      providerArchives: z
        .object({
          checked: z.number().int().nonnegative(),
          failed: z.number().int().nonnegative(),
          pending: z.number().int().nonnegative(),
          skipped: z
            .boolean()
            .describe(
              'True when the host is not the one this process runs on, or this process cannot tell which host it is (set DISPATCH_HOST_ID or DISPATCH_HOST_NAME); no provider was called and stored outcomes were left to retry'
            ),
          synced: z.number().int().nonnegative(),
          unsupported: z.number().int().nonnegative(),
        })
        .describe(
          'Archived agents on this host whose provider sync was pending or failed, retried once, by new outcome'
        ),
      recentClosures: z.array(managedReconciliationSchema),
      sweeps: z.array(
        z.object({
          results: z.array(managedReconciliationSchema),
          sweep: z.number().int().positive(),
        })
      ),
    }),
    permit: { scopes: [dispatchScopes.runtime] },
    resources: [identityStoreResource, providerArchiveResource],
  }
);
