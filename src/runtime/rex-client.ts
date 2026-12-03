import * as Trails from '@ontrails/core';
import { z } from 'zod';

import type { RexWorkspaceClient } from './rex-workspace.js';

const instanceSchema = z.object({ instance_id: z.string().min(1) });
const sessionSchema = z.object({
  label: z.string(),
  session_id: z.string().regex(/^session:.+/),
});
const inventorySchema = z.object({ sessions: z.array(sessionSchema) });
const createdSessionSchema = z.object({
  initial_windows: z.tuple([
    z.object({
      block_ids: z.tuple([z.string().regex(/^block:.+/)]),
      window_id: z.string().regex(/^window:.+/),
    }),
  ]),
  session_id: sessionSchema.shape.session_id,
});

export const createRexWorkspaceClient = (
  server: string
): RexWorkspaceClient => {
  const executable = Bun.which('rex');
  if (executable === null) {
    throw new Trails.NotFoundError('Rex executable is unavailable on PATH');
  }
  const invoke = (args: string[]): unknown => {
    const process = Bun.spawnSync(
      [
        executable,
        '-S',
        server,
        '--autostart=false',
        '--timeout',
        '3s',
        ...args,
      ],
      { maxBuffer: 1024 * 1024, stderr: 'pipe', stdout: 'pipe', timeout: 4000 }
    );
    if (!process.success) {
      throw new Error('Rex command did not complete successfully');
    }
    return JSON.parse(process.stdout.toString());
  };
  return {
    create: (label) => {
      const session = createdSessionSchema.parse(
        invoke([
          'session',
          'new',
          '--json',
          '--keep-open',
          '--shell',
          'none',
          label,
          '--',
          '/usr/bin/true',
        ])
      );
      const [starter] = session.initial_windows;
      return {
        id: session.session_id,
        starterBlockId: starter.block_ids[0],
        starterWindowId: starter.window_id,
      };
    },
    instance: () =>
      instanceSchema.parse(invoke(['whoami', '--json'])).instance_id,
    sessions: () =>
      inventorySchema
        .parse(invoke(['session', 'ls', '--json']))
        .sessions.map((session) => ({
          id: session.session_id,
          label: session.label,
        })),
  };
};
