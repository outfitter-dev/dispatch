import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const readDispatchVersion = (): string => {
  try {
    const pkgPath = join(dirname(import.meta.dir), '..', 'package.json');
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      version?: string;
    };
    return parsed.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
};

/** Commands that `bin/cli.ts` handles itself, outside the Trails contract. */
export const OPERATOR_COMMANDS = [
  {
    summary: 'Open the live Dispatch overview & Attention Queue TUI',
    usage: 'tui [--tab|--here]',
  },
  { summary: 'Toggle the floating Rex Dispatch Dashboard', usage: 'dashboard' },
  {
    summary: 'Manage the local worker daemon & HTTP MCP (start|stop|status)',
    usage: 'server <cmd>',
  },
  {
    summary: 'Shortcuts for `dispatch server start --daemon` / `stop`',
    usage: 'up / down',
  },
  {
    summary: 'Launch a new managed Codex or channel-wired Claude session',
    usage: 'new <codex|claude>',
  },
  {
    summary: 'Opt-in setup helpers (codex|claude|rex|service)',
    usage: 'setup <target>',
  },
  { summary: 'Run the Claude Code stdio lifecycle channel', usage: 'channel' },
  { summary: 'Run the stdio operator MCP server', usage: 'mcp' },
  {
    summary:
      'Print the agent usage guide for this installed version (alias: --skill)',
    usage: 'skill',
  },
  {
    summary:
      'Read locally observed Claude and Codex allowances (alias: system usage)',
    usage: 'usage [--provider <name>]',
  },
  {
    summary:
      'Show installed and latest CLI versions and outdated sessions (alias: system versions)',
    usage: 'versions [--refresh]',
  },
  {
    summary:
      'Show how managed CLIs would be updated; --confirm updates them, --restart-outdated also restarts lagging agents (alias: system update)',
    usage: 'update [cli]',
  },
  {
    summary: 'Verify Bun, Rex, Codex/Claude, hooks, config, DB, and server',
    usage: 'doctor',
  },
] as const;

export const formatRootHelp = (): string =>
  `${[
    `dispatch v${readDispatchVersion()} — Local & remote agent control plane backed by Rex`,
    '',
    'Usage: dispatch <command> [options]',
    '',
    'Operator commands:',
    ...OPERATOR_COMMANDS.map(
      ({ summary, usage }) => `  ${usage.padEnd(22)}${summary}`
    ),
    '',
    'Flat agent verbs (Trails CLI overlays):',
    '  list                  List agents; --include-archived shows archived ones (alias: agent list)',
    '  get <agent>           Show an agent by ID or <host>/<alias> (alias: agent show)',
    '  send                  Send an addressed message (alias: message send)',
    '  stop                  Stop a managed agent (alias: runtime agent stop)',
    '  archive / unarchive   Archive a finished agent or restore it (alias: agent archive|unarchive)',
    '  tail                  Read tiered agent output (alias: runtime agent output)',
    '  watch                 Wait for lifecycle/inbox events (alias: event wait)',
    '  attach / detach       Attach or detach a Rex block (alias: runtime agent attach|detach)',
    '  focus                 Focus an agent pane in Rex (alias: runtime agent focus)',
    '',
    'Structured Trails groups:',
    '  agent, attempt, event, host, inbox, message, observation, runtime, system',
    '',
    'Run `dispatch <command> --help` for details on any command.',
  ].join('\n')}\n`;
