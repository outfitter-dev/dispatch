import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { resolveDispatchConfigDir } from '../cli/config.js';

/** The largest template file that is read, and the longest opening prompt. */
export const MAX_OPENING_PROMPT_LENGTH = 65_536;

export const roleNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, {
  error:
    'Expected 1-64 lowercase letters, digits or hyphens, starting with a letter or digit',
});

/** Dispatch reads the command of a live worker back from a bounded buffer. */
const MAX_ARGS_LENGTH = 4096;

/** A prompt or a subcommand follows a value, or comes first. */
const isOptionOrValue = (args: readonly string[], at: number): boolean =>
  args[at] !== '--' &&
  (args[at]?.startsWith('-') === true ||
    args[at - 1]?.startsWith('-') === true);

const roleSettingsSchema = z.strictObject({
  args: z
    .array(z.string().min(1))
    .max(64)
    .refine((args) => args.every((_, at) => isOptionOrValue(args, at)), {
      error: 'must hold options and their values only, such as --model gpt-5',
    })
    .refine((args) => args.join(' ').length <= MAX_ARGS_LENGTH, {
      error: `must be at most ${MAX_ARGS_LENGTH} characters together`,
    })
    .refine((args) => !args.some((arg) => arg.includes('dispatch_next')), {
      error: 'must not change the dispatch_next server, which Dispatch sets',
    })
    .optional(),
  description: z.string().max(1024).optional(),
  mode: z.enum(['interactive', 'oneshot']).optional(),
  placement: z.enum(['detached', 'float', 'window']).optional(),
  readinessTimeoutMs: z.number().int().min(100).max(120_000).optional(),
});

/** How one kind of worker starts, as its host's own file describes it. */
export type RoleTemplate = Readonly<{
  /** What the worker is told first. The task follows it. */
  instructions: string;
  settings: z.infer<typeof roleSettingsSchema>;
}>;

type Env = Readonly<Record<string, string | undefined>>;

const templatesDir = (env: Env): string =>
  join(resolveDispatchConfigDir({ ...env }), 'templates');

const rolesIn = (directory: string): string[] => {
  try {
    return readdirSync(directory)
      .filter((file) => file.endsWith('.md'))
      .map((file) => file.slice(0, -'.md'.length))
      .filter((role) => roleNameSchema.safeParse(role).success)
      .toSorted();
  } catch {
    return [];
  }
};

const missing = (role: string, env: Env): Trails.NotFoundError => {
  const roles = rolesIn(templatesDir(env));
  return new Trails.NotFoundError(
    `This host has no role template named ${role}. ${
      roles.length === 0
        ? 'Its templates directory holds none'
        : `It has ${roles.join(', ')}`
    }`
  );
};

const parseTemplate = (
  role: string,
  text: string
): Trails.Result<RoleTemplate, Trails.ValidationError> => {
  const invalid = (reason: string) =>
    Trails.Result.err(
      new Trails.ValidationError(`Role template ${role} is invalid: ${reason}`)
    );
  const source = text.replace(/^\uFEFF/, '');
  if (!/^---[ \t]*\r?\n/.test(source)) {
    return Trails.Result.ok({ instructions: source.trim(), settings: {} });
  }
  const [, ...lines] = source.split(/\r?\n/);
  const end = lines.findIndex((line) => line.trimEnd() === '---');
  if (end === -1) {
    return invalid('its settings have no closing ---');
  }
  let yaml: unknown;
  try {
    yaml = Bun.YAML.parse(lines.slice(0, end).join('\n'));
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  const settings = roleSettingsSchema.safeParse(yaml ?? {});
  if (!settings.success) {
    return invalid(
      settings.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')
    );
  }
  return Trails.Result.ok({
    instructions: lines
      .slice(end + 1)
      .join('\n')
      .trim(),
    settings: settings.data,
  });
};

/** Reads `<config directory>/templates/<role>.md` of the host this runs on. */
export const readRoleTemplate = (
  role: string,
  env: Env = process.env
): Trails.Result<RoleTemplate, Trails.TrailsError> => {
  const name = roleNameSchema.safeParse(role);
  if (!name.success) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Invalid role template name: ${name.error.issues[0]?.message ?? role}`
      )
    );
  }
  const filePath = join(templatesDir(env), `${name.data}.md`);
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_OPENING_PROMPT_LENGTH) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Role template ${role} must be a file of at most ${MAX_OPENING_PROMPT_LENGTH} bytes`
        )
      );
    }
    return parseTemplate(role, readFileSync(filePath, 'utf-8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return Trails.Result.err(missing(role, env));
    }
    return Trails.Result.err(
      new Trails.InternalError(`Could not read role template ${role}`)
    );
  }
};

/** What a caller may set beside a role. Whatever it sets wins. */
type RoleRequest = Readonly<{
  initialPrompt?: string;
  mode?: 'interactive' | 'oneshot';
  placement?: 'detached' | 'float' | 'window';
  readinessTimeoutMs?: number;
}>;

/**
 * Fills in what the caller left open from a role, and puts the role's
 * instructions before the task.
 */
export const applyRoleTemplate = <T extends RoleRequest>(
  request: T,
  role: string | undefined,
  env?: Env
): Trails.Result<
  T & RoleRequest & { codexArgs?: string[] },
  Trails.TrailsError
> => {
  if (role === undefined) {
    return Trails.Result.ok(request);
  }
  const template = readRoleTemplate(role, env);
  if (template.isErr()) {
    return template;
  }
  const { instructions, settings } = template.value;
  const prompt = [instructions, request.initialPrompt ?? '']
    .filter((part) => part.trim().length > 0)
    .join('\n\n');
  if (prompt.length > MAX_OPENING_PROMPT_LENGTH) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Role template ${role} and the task are longer than ${MAX_OPENING_PROMPT_LENGTH} characters together`
      )
    );
  }
  const mode = request.mode ?? settings.mode;
  const placement = request.placement ?? settings.placement;
  const readinessTimeoutMs =
    request.readinessTimeoutMs ?? settings.readinessTimeoutMs;
  return Trails.Result.ok({
    ...request,
    ...(settings.args === undefined ? {} : { codexArgs: settings.args }),
    ...(mode === undefined ? {} : { mode }),
    ...(placement === undefined ? {} : { placement }),
    ...(prompt.length === 0 ? {} : { initialPrompt: prompt }),
    ...(readinessTimeoutMs === undefined ? {} : { readinessTimeoutMs }),
  });
};
