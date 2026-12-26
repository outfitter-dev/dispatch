import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveCliCommands, outputModePreset } from '@ontrails/cli';

import { app, trailsOverlays } from '../src/app.js';
import { OPERATOR_COMMANDS, readDispatchVersion } from '../src/cli/help.js';
import { renderSkill } from '../src/cli/skill.js';
import { ACTOR_MCP_TRAIL_IDS } from '../src/mcp-actor.js';
import {
  mcpTrailAllowlist,
  operatorHttpMcpAllowlist,
} from '../src/mcp-boundary.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const runCli = (...args: readonly string[]) => {
  const ran = Bun.spawnSync(
    [process.execPath, join(repoRoot, 'bin', 'cli.ts'), ...args],
    { stderr: 'pipe', stdout: 'pipe' }
  );
  return {
    exitCode: ran.exitCode,
    stderr: ran.stderr.toString(),
    stdout: ran.stdout.toString(),
  };
};

const commands = deriveCliCommands(app, {
  overlays: trailsOverlays,
  presets: [outputModePreset()],
}).unwrap();
const guide = renderSkill({
  overlays: trailsOverlays,
  version: readDispatchVersion(),
}).unwrap();

/** The flags of the longest command path that the words start with. */
const flagsOf = (words: readonly string[]): ReadonlySet<string> | null => {
  const [match] = commands
    .flatMap((command) =>
      (command.routes ?? []).map((route) => ({ command, path: route.path }))
    )
    .filter(({ path }) => path.every((part, index) => words[index] === part))
    .toSorted((a, b) => b.path.length - a.path.length);
  if (match !== undefined) {
    return new Set(match.command.flags.map((flag) => `--${flag.name}`));
  }
  const [name = ''] = words;
  const known = OPERATOR_COMMANDS.some(({ usage }) =>
    usage.split(/[\s/]+/u).includes(name)
  );
  return known
    ? new Set(runCli(name, '--help').stdout.match(/--[a-z][a-z-]*/gu))
    : null;
};

describe('dispatch skill', () => {
  test('prints the guide for the installed version under both spellings', () => {
    const command = runCli('skill');
    expect(command.exitCode).toBe(0);
    expect(command.stdout).toBe(guide);
    expect(runCli('--skill').stdout).toBe(guide);
    expect(guide).toStartWith('---\nname: dispatch\n');
    expect(guide).toContain(`version: '${readDispatchVersion()}'`);
    expect(guide).not.toContain('{{');
  });

  test('refuses arguments it does not know', () => {
    const ran = runCli('skill', '--json');
    expect(ran.exitCode).toBe(1);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toContain('Usage: dispatch skill');
  });

  test('lists every command route and every MCP tool', () => {
    for (const { routes = [] } of commands) {
      for (const { path } of routes) {
        expect(guide).toContain(`\`${path.join(' ')}\``);
      }
    }
    const sections: readonly (readonly [string, readonly string[]])[] = [
      ['Your tools are ', ACTOR_MCP_TRAIL_IDS],
      ['The server started with ', operatorHttpMcpAllowlist],
      ['`dispatch mcp` runs ', mcpTrailAllowlist],
    ];
    for (const [start, ids] of sections) {
      const line = guide.split('\n').find((text) => text.startsWith(start));
      const tools = line?.match(/dispatch_next_\w+/gu)?.toSorted();
      expect(tools).toEqual(
        ids.map((id) => `dispatch_next_${id.replaceAll('.', '_')}`).toSorted()
      );
    }
    expect(guide).not.toContain('`--input-json`');
    // `tail` needs a different target in each mode, so no option of it is
    // always required and the prose names them.
    for (const flag of [
      '--conversation-id',
      '--transcript-path',
      '--host-id',
      '--block-id',
    ]) {
      expect(guide.split('\n').find((l) => l.startsWith('`tail`'))).toContain(
        flag
      );
    }
  });

  test('every example names a real command and real flags', () => {
    const prose = readFileSync(
      join(repoRoot, 'src', 'cli', 'skill.md'),
      'utf-8'
    );
    const examples = [
      ...prose.matchAll(/^\s*dispatch (.+)$/gmu),
      ...prose.matchAll(/`dispatch ([^<`]+)`/gu),
    ].map(([, line = '']) => line.replaceAll(/"[^"]*"/gu, 'TEXT').split(' '));
    expect(examples.length).toBeGreaterThan(10);
    for (const words of examples) {
      const flags = flagsOf(words);
      const example = `dispatch ${words.join(' ')}`;
      expect({ example, known: flags !== null }).toEqual({
        example,
        known: true,
      });
      const unknown = words.filter(
        (word) => word.startsWith('--') && !flags?.has(word)
      );
      expect({ example, unknown }).toEqual({ example, unknown: [] });
    }
  });
});
