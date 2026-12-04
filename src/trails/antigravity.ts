import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import * as Trails from '@ontrails/core';
import { Result } from '@ontrails/core';
import { z } from 'zod';

import { withLocalAcpSession } from '../providers/acp-client.js';
import { launchAntigravity, readAntigravity } from '../runtime/antigravity.js';
import { identityStoreResource } from '../services/identity.js';
import { normalizeAlias } from '../store/identity/ids.js';

const namedActor = z.object({
  name: z
    .string()
    .refine((value) => normalizeAlias(value).isOk())
    .describe('Name within this Dispatch station'),
  stationId: z
    .string()
    .regex(/^st_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Exact Dispatch station ID'),
});
const enrollment = namedActor.extend({
  cwd: z.string(),
  executable: z.string(),
  id: z.string(),
  nativeSessionId: z.string().nullable(),
  profile: z.string(),
  provider: z.literal('antigravity'),
  state: z.enum(['pending', 'ready', 'loading']),
});
const launchInput = namedActor.extend({
  cwd: z
    .string()
    .refine((value) => isAbsolute(value) && !value.includes('\0'))
    .describe('Absolute workspace directory'),
  profile: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
    .describe('Antigravity CLI app-data profile name'),
});

const configuredExecutable = (env: Trails.TrailContext['env']) => {
  const executable = env?.DISPATCH_AGY_PATH ?? Bun.which('agy');
  if (executable === null || !isAbsolute(executable)) {
    throw new Error('An absolute agy executable is required');
  }
  const resolved = realpathSync(executable);
  accessSync(resolved, constants.X_OK);
  if (!statSync(resolved).isFile()) {
    throw new Error('An agy executable file is required');
  }
  return resolved;
};

const launchOutput = enrollment.extend({
  created: z.boolean(),
  nativeSessionId: z.string(),
  state: z.literal('ready'),
});

const workspaceDirectory = (path: string) => {
  const resolved = realpathSync(path);
  accessSync(resolved, constants.X_OK);
  if (!statSync(resolved).isDirectory()) {
    throw new Error('An absolute workspace directory is required');
  }
  return resolved;
};

export const runtimeAntigravityLaunch = Trails.trail(
  'runtime.antigravity.launch',
  {
    description:
      'Launch or reload one named Antigravity session through the local agy CLI',
    idempotent: true,
    implementation: async (input, context) => {
      let executable: string;
      try {
        executable = configuredExecutable(context.env);
      } catch {
        return Result.err(
          new Trails.NotFoundError(
            'Install the Antigravity CLI or set DISPATCH_AGY_PATH to an absolute executable path.'
          )
        );
      }
      let cwd: string;
      try {
        cwd = workspaceDirectory(input.cwd);
      } catch {
        return Result.err(
          new Trails.ValidationError(
            'The Antigravity workspace must be an accessible directory.'
          )
        );
      }
      try {
        const store = identityStoreResource.from(context);
        const result: Result<
          z.infer<typeof launchOutput>,
          Trails.TrailsError
        > = await launchAntigravity(
          store,
          { ...input, cwd, executable },
          (sessionId) =>
            withLocalAcpSession(
              {
                args: [
                  'acp',
                  '--stdio',
                  '--sandbox',
                  '--disable-telemetry',
                  '--include-default-customizations=false',
                  '--app-data-dir',
                  input.profile,
                ],
                cwd,
                executable,
                requireLoad: true,
                sessionId,
              },
              (session) => session.id
            )
        );
        return result;
      } catch {
        return Result.err(
          new Trails.InternalError(
            'Could not persist the Antigravity enrollment. Check the Dispatch station and local database.'
          )
        );
      }
    },
    input: launchInput,
    intent: 'write',
    meta: { intendedSurface: 'cli-only' },
    output: launchOutput,
    permit: 'public',
    resources: [identityStoreResource],
  }
);

export const runtimeAntigravityStatus = Trails.trail(
  'runtime.antigravity.status',
  {
    description:
      'Inspect a named Antigravity enrollment and its local ownership state',
    implementation: (input, context) => {
      const result: Result<
        z.infer<typeof enrollment>,
        Trails.TrailsError
      > = readAntigravity(
        identityStoreResource.from(context),
        input.stationId,
        input.name
      );
      return result;
    },
    input: namedActor,
    intent: 'read',
    meta: { intendedSurface: 'cli-only' },
    output: enrollment,
    permit: 'public',
    resources: [identityStoreResource],
  }
);
