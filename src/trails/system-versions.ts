import { Result, trail } from '@ontrails/core';
import { z } from 'zod';

import { listOutdatedSessions } from '../inspection/cli-versions.js';
import { dispatchScopes } from '../permits.js';
import { identityStoreResource } from '../services/identity.js';
import { managedClis } from '../versions/catalog.js';
import { cliVersionsResource } from '../versions/inventory.js';
import { cliProvenances } from '../versions/probe.js';

const systemVersionsOutput = z.object({
  clis: z.array(
    z.object({
      cli: z.enum(managedClis),
      installedVersion: z.string().nullable(),
      latestCheckedAt: z.string().nullable(),
      latestVersion: z.string().nullable(),
      path: z.string().nullable(),
      provenance: z.enum(cliProvenances).nullable(),
      updateAvailable: z.boolean().nullable(),
    })
  ),
  outdatedSessions: z.array(
    z.object({
      agentId: z.string(),
      cli: z.enum(managedClis),
      installedVersion: z.string(),
      launchedVersion: z.string(),
    })
  ),
  outdatedSessionsTruncated: z.boolean(),
});

type SystemVersions = z.infer<typeof systemVersionsOutput>;

export const systemVersions = trail('system.versions', {
  description:
    'Report installed and latest versions of the CLIs Dispatch manages, and current sessions launched with an older one',
  examples: [
    {
      expected: {
        clis: [],
        outdatedSessions: [],
        outdatedSessionsTruncated: false,
      },
      input: {},
      name: 'No managed CLI on this host',
    },
  ],
  implementation: async (
    input,
    context
  ): Promise<Result<SystemVersions, Error>> => {
    const clis = await cliVersionsResource
      .from(context)
      .report({ refresh: input.refresh });
    const outdated = listOutdatedSessions(
      identityStoreResource.from(context).databaseConnection(),
      context.env ?? {},
      new Map(clis.map((entry) => [entry.cli, entry.installedVersion]))
    );
    return Result.ok({
      clis,
      outdatedSessions: outdated.sessions.map(
        ({ agentId, cli, installedVersion, launchedVersion }) => ({
          agentId,
          cli,
          installedVersion,
          launchedVersion,
        })
      ),
      outdatedSessionsTruncated: outdated.truncated,
    });
  },
  input: z.object({
    refresh: z
      .boolean()
      .default(false)
      .describe('Ask the vendors now instead of using a recent cached answer'),
  }),
  intent: 'read',
  output: systemVersionsOutput,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource, cliVersionsResource],
});
