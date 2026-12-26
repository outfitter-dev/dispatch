#!/usr/bin/env bun

import { join } from 'node:path';

import { createTrailContext, resolveTrailsOverlays } from '@ontrails/core';
import { devPermitPreset, outputModePreset, permitPreset } from '@ontrails/cli';
import { surface } from '@ontrails/commander';

import * as appModule from '../src/app.js';
import { localOperatorPermit } from '../src/permits.js';
import { runDoctorCommand } from '../src/cli/doctor.js';
import { formatRootHelp, readDispatchVersion } from '../src/cli/help.js';
import { runNewCommand } from '../src/cli/new.js';
import { runServerCommand } from '../src/cli/server.js';
import { runSetupCommand } from '../src/cli/setup.js';
import { renderSkill } from '../src/cli/skill.js';
import { planTuiCommand } from '../src/cli/tui.js';

const runSiblingScript = (
  scriptName: string,
  args: readonly string[]
): number => {
  const scriptPath = join(import.meta.dirname, scriptName);
  const result = Bun.spawnSync([process.execPath, scriptPath, ...args], {
    env: { ...process.env },
    stderr: 'inherit',
    stdin: 'inherit',
    stdout: 'inherit',
  });
  return result.exitCode;
};

const rawArgs = process.argv.slice(2);
const [command, ...rest] = rawArgs;

if (command === undefined || command === '-h' || command === '--help') {
  process.stdout.write(formatRootHelp());
  process.exit(0);
}

if (command === '-V' || command === '--version' || command === 'version') {
  process.stdout.write(`dispatch ${readDispatchVersion()}\n`);
  process.exit(0);
}

if (command === 'tui') {
  const plan = await planTuiCommand(rest);
  process.exit(
    plan.kind === 'done' ? plan.exitCode : runSiblingScript('tui.ts', plan.args)
  );
}

if (command === 'dashboard') {
  process.exit(runSiblingScript('tui.ts', ['toggle-dashboard', ...rest]));
}

if (command === 'server') {
  process.exit(await runServerCommand(rest));
}

if (command === 'up') {
  process.exit(await runServerCommand(['start', '--daemon', ...rest]));
}

if (command === 'down') {
  process.exit(await runServerCommand(['stop', ...rest]));
}

if (command === 'setup') {
  process.exit(await runSetupCommand(rest));
}

if (command === 'new') {
  process.exit(await runNewCommand(rest));
}

if (command === 'channel') {
  const channelArgs = rest.some((arg) => arg === '--actor')
    ? rest.filter((arg) => arg !== '--actor')
    : ['--lifecycle', ...rest];
  process.exit(runSiblingScript('claude-channel.ts', channelArgs));
}

if (command === 'mcp') {
  process.exit(runSiblingScript('mcp.ts', rest));
}

if (command === 'doctor') {
  process.exit(await runDoctorCommand(rest));
}

const { app } = appModule;
const overlays = resolveTrailsOverlays(appModule, '../src/app.js');

if (command === '--skill' || command === 'skill') {
  if (rest.length > 0) {
    const asked = rest[0] === '-h' || rest[0] === '--help';
    const usage = 'Usage: dispatch skill\n';
    (asked ? process.stdout : process.stderr).write(usage);
    process.exit(asked ? 0 : 1);
  }
  const skill = renderSkill({ overlays, version: readDispatchVersion() });
  if (skill.isErr()) {
    process.stderr.write(`${skill.error.message}\n`);
    process.exit(1);
  }
  await Bun.write(Bun.stdout, skill.value);
  process.exit(0);
}

// `--quiet` only affects the framework's own `trails run`.
const outputFlags = outputModePreset().filter((flag) => flag.name !== 'quiet');

await surface(app, {
  createContext: () =>
    createTrailContext({ permit: localOperatorPermit('dispatch-cli') }),
  name: 'dispatch',
  overlays,
  presets: [outputFlags, permitPreset(), devPermitPreset()],
  version: readDispatchVersion(),
});
