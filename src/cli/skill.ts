import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { deriveCliCommands } from '@ontrails/cli';
import type { CliCommand } from '@ontrails/cli';
import { Result } from '@ontrails/core';
import type { Topo } from '@ontrails/core';
import { deriveMcpTools } from '@ontrails/mcp';

import { app } from '../app.js';
import { ACTOR_MCP_TRAIL_IDS, actorMessagingApp } from '../mcp-actor.js';
import {
  mcpTrailAllowlist,
  operatorHttpMcpAllowlist,
} from '../mcp-boundary.js';
import { OPERATOR_COMMANDS } from './help.js';

type Overlays = NonNullable<
  Parameters<typeof deriveCliCommands>[1]
>['overlays'];

const cell = (value: string): string => value.replaceAll('|', String.raw`\|`);

const table = (
  head: readonly string[],
  rows: readonly (readonly string[])[]
): string =>
  [head, head.map(() => '---'), ...rows]
    .map((row) => `| ${row.map(cell).join(' | ')} |`)
    .join('\n');

const requiredInputs = (command: CliCommand): string => {
  const args = new Set(command.args.map((arg) => arg.name));
  const inputs = command.flags
    .filter((flag) => flag.required && flag.role === undefined)
    .map((flag) => (args.has(flag.name) ? `<${flag.name}>` : `--${flag.name}`));
  return inputs.length === 0 ? '' : inputs.map((i) => `\`${i}\``).join(' ');
};

const commandRow = (command: CliCommand): readonly string[] => {
  const paths = (command.routes ?? [])
    .toSorted((a, b) => a.path.length - b.path.length)
    .map((route) => `\`${route.path.join(' ')}\``);
  return [
    paths.join(' or '),
    command.intent,
    requiredInputs(command),
    command.description ?? '',
  ];
};

const toolNames = (
  graph: Topo,
  include: readonly string[],
  overlays?: Overlays
): Result<string, Error> =>
  deriveMcpTools(graph, { include, overlays }).map((tools) =>
    tools.map((tool) => `\`${tool.name}\``).join(', ')
  );

/**
 * The agent usage guide for the installed version. The prose is `skill.md`;
 * every command and tool in the reference is derived from the contract that
 * the CLI and the MCP servers serve, so the two cannot drift apart.
 */
export const renderSkill = (
  options: Readonly<{ overlays?: Overlays; version: string }>
): Result<string, Error> => {
  const { overlays, version } = options;
  const commands = deriveCliCommands(app, { overlays });
  if (commands.isErr()) {
    return commands;
  }
  const operator = toolNames(app, operatorHttpMcpAllowlist, overlays);
  if (operator.isErr()) {
    return operator;
  }
  const readOnly = toolNames(app, mcpTrailAllowlist, overlays);
  if (readOnly.isErr()) {
    return readOnly;
  }
  const actor = toolNames(actorMessagingApp, ACTOR_MCP_TRAIL_IDS);
  if (actor.isErr()) {
    return actor;
  }
  const sections: Record<string, string> = {
    ACTOR_TOOLS: actor.value,
    COMMANDS: table(
      ['Command', 'Effect', 'Always required', 'What it does'],
      commands.value.map(commandRow)
    ),
    LOCAL_COMMANDS: table(
      ['Command', 'What it does'],
      OPERATOR_COMMANDS.map(({ summary, usage }) => [`\`${usage}\``, summary])
    ),
    OPERATOR_TOOLS: operator.value,
    READ_ONLY_TOOLS: readOnly.value,
    VERSION: version,
  };
  const template = readFileSync(join(import.meta.dir, 'skill.md'), 'utf-8');
  return Result.ok(
    template.replaceAll(
      /\{\{([A-Z_]+)\}\}/gu,
      (marker, name: string) => sections[name] ?? marker
    )
  );
};
