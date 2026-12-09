#!/usr/bin/env bun

import { resolve } from 'node:path';

import { agentServer } from 'tui/agent';

import { createDashboardDataSource } from '../src/tui/data-source.js';
import { toggleFloatingDashboard } from '../src/tui/floating-dashboard.js';
import { runDashboardTui } from '../src/tui/runner.js';

interface ParsedFlags {
  dbPath?: string;
  help: boolean;
  json: boolean;
  label?: string;
  pollMs?: number;
  server?: string;
  sessionId?: string;
  stationId?: string;
  windowId?: string;
}

const STRING_FLAG_MAP: Readonly<
  Record<
    string,
    'dbPath' | 'label' | 'server' | 'sessionId' | 'stationId' | 'windowId'
  >
> = {
  '--db': 'dbPath',
  '--label': 'label',
  '--server': 'server',
  '--session-id': 'sessionId',
  '--station-id': 'stationId',
  '--window-id': 'windowId',
};

const parseFlags = (args: readonly string[]): ParsedFlags => {
  const flags: ParsedFlags = {
    help: false,
    json: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];
    if (arg === undefined) {
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--poll-ms' && next !== undefined) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isFinite(parsed) && parsed >= 100) {
        flags.pollMs = parsed;
      }
      index += 1;
      continue;
    }
    const mapped = STRING_FLAG_MAP[arg];
    if (mapped !== undefined && next !== undefined) {
      flags[mapped] = mapped === 'dbPath' ? resolve(next) : next;
      index += 1;
    }
  }
  return flags;
};

const printUsage = (): void => {
  process.stdout.write(
    [
      'Usage:',
      '  bun bin/tui.ts [--server <unix://...>] [--station-id <id>] [--db <path>] [--poll-ms <ms>]',
      '  bun bin/tui.ts toggle-dashboard --server <unix://...> --session-id <session:...> [--window-id <window:...>] [--station-id <id>] [--db <path>] [--label <label>] [--json]',
      '  bun bin/tui.ts mcp',
      '',
    ].join('\n')
  );
};

const rawArgs = process.argv.slice(2);
const [subcommand] = rawArgs;

if (subcommand === 'toggle-dashboard') {
  const flags = parseFlags(rawArgs.slice(1));
  if (
    flags.help ||
    flags.server === undefined ||
    flags.sessionId === undefined
  ) {
    printUsage();
    process.exit(flags.help ? 0 : 1);
  }
  const result = toggleFloatingDashboard({
    dbPath: flags.dbPath,
    label: flags.label,
    server: flags.server,
    sessionId: flags.sessionId,
    stationId: flags.stationId,
    windowId: flags.windowId,
  });
  if (result.isErr()) {
    process.stderr.write(`${result.error.message}\n`);
    process.exit(1);
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result.value)}\n`);
  } else {
    process.stdout.write(
      `Dashboard ${result.value.action} (${result.value.layerId}, state=${result.value.layerState}, block=${result.value.blockId})\n`
    );
  }
  process.exit(0);
}

const agent = agentServer({
  allow: (step) => step.component !== 'dialog',
  name: 'dispatch-tui',
});
if (!agent.serve()) {
  const flags = parseFlags(rawArgs);
  if (flags.help) {
    printUsage();
    process.exit(0);
  }

  const dataSource = createDashboardDataSource({
    dbPath: flags.dbPath,
    server: flags.server,
    stationId: flags.stationId,
  });

  const tuiScriptPath = import.meta.filename;
  const resumeArgv = [process.execPath, tuiScriptPath, ...rawArgs];

  const runtime = runDashboardTui({
    agent,
    cwd: process.cwd(),
    loadSnapshot: () => dataSource.loadSnapshot(),
    onClose: () => {
      dataSource.close();
    },
    pollIntervalMs: flags.pollMs,
    resumeArgv,
    server: flags.server,
  });

  const code = await runtime.done();
  process.exit(code);
}
