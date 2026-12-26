#!/usr/bin/env bun

import { resolve } from 'node:path';

import { openIdentityStore } from '../src/store/identity/store.js';
import { createAttentionQueueStore } from '../src/tui/attention-queue.js';
import type { AttentionItemKind } from '../src/tui/attention-queue.js';
import type { DashboardViewMode } from '../src/tui/dashboard-state.js';
import {
  createDashboardDataSource,
  resolveDispatchDbPath,
} from '../src/tui/data-source.js';
import { openDashboard } from '../src/tui/open-dashboard.js';
import { runDashboardTui } from '../src/tui/runner.js';
import { readUpdateNotice } from '../src/versions/inventory.js';

interface ParsedFlags {
  agentId?: string;
  blockId?: string;
  choices: string[];
  context?: string;
  dbPath?: string;
  help: boolean;
  impact?: number;
  json: boolean;
  kind?: AttentionItemKind;
  label?: string;
  operatorActorId?: string;
  pollMs?: number;
  server?: string;
  sessionId?: string;
  hostId?: string;
  summary?: string;
  view?: DashboardViewMode;
  windowId?: string;
}

const STRING_FLAG_MAP: Readonly<
  Record<
    string,
    | 'agentId'
    | 'blockId'
    | 'context'
    | 'dbPath'
    | 'label'
    | 'operatorActorId'
    | 'server'
    | 'sessionId'
    | 'hostId'
    | 'summary'
    | 'windowId'
  >
> = {
  '--agent-id': 'agentId',
  '--block-id': 'blockId',
  '--context': 'context',
  '--db': 'dbPath',
  '--host-id': 'hostId',
  '--label': 'label',
  '--operator-actor-id': 'operatorActorId',
  '--server': 'server',
  '--session-id': 'sessionId',
  '--station-id': 'hostId',
  '--summary': 'summary',
  '--window-id': 'windowId',
};

const parseSpecialFlag = (
  flags: ParsedFlags,
  arg: string,
  next: string | undefined
): boolean => {
  if (next === undefined) {
    return false;
  }
  if (arg === '--choice') {
    flags.choices.push(next);
    return true;
  }
  if (arg === '--kind') {
    if (next === 'approval' || next === 'question' || next === 'completion') {
      flags.kind = next;
    }
    return true;
  }
  if (arg === '--impact') {
    const parsed = Number.parseInt(next, 10);
    if (Number.isFinite(parsed)) {
      flags.impact = parsed;
    }
    return true;
  }
  if (arg === '--poll-ms') {
    const parsed = Number.parseInt(next, 10);
    if (Number.isFinite(parsed) && parsed >= 100) {
      flags.pollMs = parsed;
    }
    return true;
  }
  return false;
};

const parseFlags = (args: readonly string[]): ParsedFlags => {
  const flags: ParsedFlags = {
    choices: [],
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
    if (parseSpecialFlag(flags, arg, next)) {
      index += 1;
      continue;
    }
    if (arg === '--view' && next !== undefined) {
      if (next === 'attention' || next === 'overview') {
        flags.view = next;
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
      '  bun bin/tui.ts [--server <unix://...>] [--host-id <id>] [--operator-actor-id <id>] [--db <path>] [--poll-ms <ms>] [--view <overview|attention>]',
      '  dispatch tui --tab    Open the TUI as the labeled tab of the Dispatch Rex session',
      '  dispatch tui --here   Run the TUI in this terminal, even inside that session',
      '  bun bin/tui.ts toggle-dashboard --server <unix://...> --session-id <session:...> [--window-id <window:...>] [--host-id <id>] [--db <path>] [--label <label>] [--view <overview|attention>] [--json]',
      '  bun bin/tui.ts enqueue-attention --agent-id <conversation-id> --kind <approval|question|completion> --summary <text> [--context <text>] [--choice <label> ...] [--impact <n>] [--block-id <id>] [--host-id <id>] [--db <path>] [--json]',
      '',
    ].join('\n')
  );
};

const hasValidEnqueueArgs = (
  flags: ParsedFlags
): flags is ParsedFlags & {
  agentId: string;
  kind: AttentionItemKind;
  summary: string;
} =>
  !flags.help &&
  flags.agentId !== undefined &&
  flags.kind !== undefined &&
  flags.summary !== undefined &&
  flags.summary.trim().length > 0;

const runEnqueueAttention = (flags: ParsedFlags): number => {
  if (!hasValidEnqueueArgs(flags)) {
    printUsage();
    return flags.help ? 0 : 1;
  }
  const opened = openIdentityStore(resolveDispatchDbPath(flags.dbPath));
  if (opened.isErr()) {
    process.stderr.write(`${opened.error.message}\n`);
    return 1;
  }
  const identity = opened.value;
  try {
    const conversation = identity.getConversation(flags.agentId);
    if (conversation.isErr()) {
      process.stderr.write(`${conversation.error.message}\n`);
      return 1;
    }
    const binding = identity.currentBinding(conversation.value.id);
    const current = binding.isOk() ? binding.value : null;
    const activeBinding = current?.endedAt === null ? current : null;
    const item = createAttentionQueueStore(identity).enqueue({
      agentId: conversation.value.id,
      agentLabel: `${conversation.value.provider}-${conversation.value.id.slice(-8)}`,
      blockId: flags.blockId ?? activeBinding?.rexBlockId ?? null,
      choices: flags.choices,
      context: flags.context ?? '',
      hostId: flags.hostId ?? conversation.value.hostId,
      impact: flags.impact ?? (flags.kind === 'approval' ? 2 : 1),
      kind: flags.kind,
      provider: conversation.value.provider,
      requiresDigestPin: flags.kind === 'approval',
      summary: flags.summary.trim(),
      targetGeneration: activeBinding?.generation ?? null,
    });
    const output = flags.json
      ? JSON.stringify(item)
      : `Enqueued ${item.kind} ${item.id} for ${item.agentLabel} (gen=${String(item.targetGeneration ?? 'none')}, digest=${item.contentDigest.slice(0, 12)})`;
    process.stdout.write(`${output}\n`);
    return 0;
  } finally {
    identity.close();
  }
};

const rawArgs = process.argv.slice(2);
const [subcommand] = rawArgs;

if (subcommand === 'enqueue-attention') {
  const flags = parseFlags(rawArgs.slice(1));
  process.exit(runEnqueueAttention(flags));
}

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
  const result = openDashboard({
    dbPath: flags.dbPath,
    hostId: flags.hostId,
    label: flags.label,
    server: flags.server,
    sessionId: flags.sessionId,
    view: flags.view,
    windowId: flags.windowId,
  });
  if (result.isErr()) {
    process.stderr.write(`${result.error.message}\n`);
    process.exit(1);
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result.value)}\n`);
  } else if (result.value.layerId === null) {
    process.stdout.write(
      `Dashboard ${result.value.action} (tab, window=${result.value.windowId}, block=${result.value.blockId})\n`
    );
  } else {
    process.stdout.write(
      `Dashboard ${result.value.action} (${result.value.layerId}, state=${result.value.layerState}, block=${result.value.blockId})\n`
    );
  }
  process.exit(0);
}

const flags = parseFlags(rawArgs);
if (flags.help) {
  printUsage();
  process.exit(0);
}

const dataSource = createDashboardDataSource({
  dbPath: flags.dbPath,
  hostId: flags.hostId,
  operatorActorId: flags.operatorActorId,
  server: flags.server,
});

const tuiScriptPath = import.meta.filename;
const resumeArgv = [process.execPath, tuiScriptPath, ...rawArgs];

const ran = await runDashboardTui({
  cwd: process.cwd(),
  dbPath: flags.dbPath,
  initialViewMode: flags.view,
  listAttentionItems: () => dataSource.listAttentionItems(),
  loadSnapshot: () => dataSource.loadSnapshot(),
  onAgentFocused: (agentId) => {
    dataSource.markConversationSeen(agentId);
  },
  onClose: () => {
    dataSource.close();
  },
  operatorActorId: flags.operatorActorId,
  pollIntervalMs: flags.pollMs,
  resolveAttention: (input) => dataSource.resolveAttention(input),
  resumeArgv,
  server: flags.server,
  updateNotice: readUpdateNotice(process.env),
});

if (ran.isErr()) {
  process.stderr.write(`${ran.error.message}\n`);
  process.exit(1);
}
// After a signal, `tui` ends the process with that signal's code.
if (ran.value === null) {
  process.exit(0);
}
