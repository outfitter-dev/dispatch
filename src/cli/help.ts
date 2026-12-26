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

export const formatRootHelp = (): string =>
  `${[
    `dispatch v${readDispatchVersion()} — Local & remote agent control plane backed by Rex`,
    '',
    'Usage: dispatch <command> [options]',
    '',
    'Operator commands:',
    '  tui [--tab|--here]    Open the live Dispatch overview & Attention Queue TUI',
    '  dashboard             Toggle the floating Rex Dispatch Dashboard',
    '  server <cmd>          Manage the local worker daemon & HTTP MCP (start|stop|status)',
    '  up / down             Shortcuts for `dispatch server start --daemon` / `stop`',
    '  new <codex|claude>    Launch a new managed Codex or channel-wired Claude session',
    '  setup <target>        Opt-in setup helpers (codex|claude|rex|service)',
    '  channel               Run the Claude Code stdio lifecycle channel',
    '  mcp                   Run the stdio operator MCP server',
    '  versions [--refresh]  Show installed and latest CLI versions and outdated sessions (alias: system versions)',
    '  doctor                Verify Bun, Rex, Codex/Claude, hooks, config, DB, and server',
    '',
    'Flat agent verbs (Trails CLI overlays):',
    '  list                  List agents; --include-archived shows archived ones (alias: agent list)',
    '  get <id>              Show an agent (alias: agent show)',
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
