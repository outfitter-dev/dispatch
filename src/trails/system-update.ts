import { InternalError, Result, trail } from '@ontrails/core';
import { z } from 'zod';

import { listOutdatedSessions } from '../inspection/cli-versions.js';
import { dispatchScopes } from '../permits.js';
import { identityStoreResource } from '../services/identity.js';
import { managedClis } from '../versions/catalog.js';
import { cliVersionsResource } from '../versions/inventory.js';
import { cliProvenances } from '../versions/probe.js';
import {
  planUpdate,
  updatableClis,
  updateActions,
} from '../versions/update-plan.js';
import type { UpdatePlan } from '../versions/update-plan.js';
import { cliUpdaterResource } from '../versions/updater.js';
import type { CliUpdater } from '../versions/updater.js';

const updateOutcomes = ['planned', 'unchanged', 'updated'] as const;

const updateSchema = z.object({
  action: z.enum(updateActions),
  cli: z.enum(updatableClis),
  command: z.array(z.string()).nullable(),
  installedVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  outcome: z.enum(updateOutcomes),
  provenance: z.enum(cliProvenances).nullable(),
  reason: z.string(),
  /** The version read after the updater ran. */
  verifiedVersion: z.string().nullable(),
});

const systemUpdateOutput = z.object({
  /** False for a preview, which changes nothing. */
  applied: z.boolean(),
  outdatedSessions: z.array(
    z.object({
      agentId: z.string(),
      cli: z.enum(managedClis),
      installedVersion: z.string(),
      launchedVersion: z.string(),
    })
  ),
  outdatedSessionsTruncated: z.boolean(),
  updates: z.array(updateSchema),
});

type SystemUpdate = z.infer<typeof systemUpdateOutput>;
type UpdateResult = z.infer<typeof updateSchema>;

const describePlan = (
  plan: UpdatePlan,
  outcome: UpdateResult['outcome'],
  verifiedVersion: string | null = null
): UpdateResult => ({
  ...plan,
  command: plan.command === null ? null : [...plan.command],
  outcome,
  verifiedVersion,
});

/** Runs one planned update and accepts it only once the new copy answers. */
const applyUpdate = async (
  plan: UpdatePlan,
  updater: CliUpdater
): Promise<Result<UpdateResult, Error>> => {
  if (plan.action !== 'update' || plan.command === null) {
    return Result.ok(describePlan(plan, 'unchanged'));
  }
  const run = await updater.run(plan.command);
  if (run.exitCode !== 0) {
    const ending =
      run.exitCode === null ? 'did not finish' : `exited with ${run.exitCode}`;
    return Result.err(
      new InternalError(
        `${plan.cli}: \`${plan.command.join(' ')}\` ${ending}${run.outputTail === '' ? '' : `\n${run.outputTail}`}`
      )
    );
  }
  const { version } = await updater.inspect(plan.cli);
  return version === null
    ? Result.err(
        new InternalError(
          `${plan.cli}: the updater finished, but the installed copy no longer reports its version`
        )
      )
    : Result.ok(
        describePlan(
          plan,
          version === plan.installedVersion ? 'unchanged' : 'updated',
          version
        )
      );
};

export const systemUpdate = trail('system.update', {
  args: ['target'],
  description:
    'Show how each CLI that Dispatch manages would be updated, and with confirmation update it the way it was installed',
  dryRun: true,
  examples: [
    {
      expected: {
        applied: false,
        outdatedSessions: [],
        outdatedSessionsTruncated: false,
        updates: [],
      },
      input: {},
      name: 'Nothing to update on this host',
    },
  ],
  implementation: async (
    input,
    context
  ): Promise<Result<SystemUpdate, Error>> => {
    const applied = input.confirm && context.dryRun !== true;
    const updater = cliUpdaterResource.from(context);
    const reports = await cliVersionsResource
      .from(context)
      .report({ refresh: applied });
    const plans = updatableClis.flatMap((cli) => {
      const report = reports.find((entry) => entry.cli === cli);
      return report === undefined ||
        (input.target !== 'all' && input.target !== cli)
        ? []
        : [planUpdate(cli, report, updater.realPathOf)];
    });

    const updates: UpdateResult[] = [];
    const failures: string[] = [];
    for (const plan of plans) {
      if (!applied) {
        updates.push(describePlan(plan, 'planned'));
        continue;
      }
      // Package managers lock themselves, so updates run one at a time.
      const result = await applyUpdate(plan, updater);
      if (result.isErr()) {
        failures.push(result.error.message);
      } else {
        updates.push(result.value);
      }
    }
    if (failures.length > 0) {
      const finished = updates
        .filter((update) => update.outcome === 'updated')
        .map((update) => `${update.cli} ${update.verifiedVersion}`);
      return Result.err(
        new InternalError(
          [
            ...failures,
            ...(finished.length === 0
              ? []
              : [`Updated: ${finished.join(', ')}`]),
          ].join('\n')
        )
      );
    }

    const outdated = listOutdatedSessions(
      identityStoreResource.from(context).databaseConnection(),
      context.env ?? {},
      new Map(
        updates.map((update) => [
          update.cli,
          update.verifiedVersion ?? update.installedVersion,
        ])
      )
    );
    return Result.ok({
      applied,
      outdatedSessions: outdated.sessions,
      outdatedSessionsTruncated: outdated.truncated,
      updates,
    });
  },
  input: z.object({
    confirm: z
      .boolean()
      .default(false)
      .describe('Run the updates. Without it, the plan is only shown'),
    target: z
      .enum([...updatableClis, 'all'])
      .default('all')
      .describe('The CLI to update'),
  }),
  intent: 'write',
  output: systemUpdateOutput,
  permit: { scopes: [dispatchScopes.admin] },
  resources: [identityStoreResource, cliVersionsResource, cliUpdaterResource],
});
