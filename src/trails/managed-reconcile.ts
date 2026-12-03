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
import { identityStoreResource } from '../services/identity.js';
import { internalError } from '../store/identity/errors.js';

const input = z.object({
  intervalMs: z
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(1000)
    .describe('Delay between bounded read-only Rex inventory sweeps'),
  stationId: z
    .string()
    .regex(/^st_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Exact station with an owned Rex workspace'),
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
    const workspace = getOwnedRexWorkspace(identity, request.stationId);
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
      const result = reconcileManagedLaunches(
        identity,
        request.stationId,
        client
      );
      if (result.isErr()) {
        return result;
      }
      sweeps.push({ results: result.value, sweep: index + 1 });
    }
    return Trails.Result.ok({
      recentClosures: recentManagedClosures(identity, request.stationId),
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
    description:
      'Reconcile owned launch lifecycle from fresh Rex inventory without closing panes',
    idempotent: true,
    implementation,
    input,
    intent: 'write',
    meta: { intendedSurface: 'cli-only' },
    output: z.object({
      recentClosures: z.array(managedReconciliationSchema),
      sweeps: z.array(
        z.object({
          results: z.array(managedReconciliationSchema),
          sweep: z.number().int().positive(),
        })
      ),
    }),
    permit: 'public',
    resources: [identityStoreResource],
  }
);
