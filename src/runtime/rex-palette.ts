import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type RexPaletteCatalogId =
  | 'dispatch.attach'
  | 'dispatch.attention_queue'
  | 'dispatch.list'
  | 'dispatch.message'
  | 'dispatch.spawn'
  | 'dispatch.stop'
  | 'dispatch.toggle_float';

export type RexPaletteActionSpec = Readonly<{
  args: Readonly<Record<string, string>>;
  category: 'Dispatch';
  description: string;
  id: RexPaletteCatalogId;
  keywords: readonly string[];
  rexActionName: string;
  title: string;
  usesInput: boolean;
  usesPick: boolean;
}>;

/**
 * Canonical catalog of Dispatch Next Rex command-palette actions.
 *
 * Rex 1.0.1 enforces `[a-z0-9_]+` for custom `rex.action` names (dotted names
 * belong to client/block actions and fail `rex config check`), so each entry
 * exposes both its logical Dispatch catalog `id` (`dispatch.*`) and its
 * Rex-legal `rexActionName` (`dispatch_*`).
 */
export const REX_PALETTE_ACTIONS: readonly RexPaletteActionSpec[] = [
  {
    args: { block_id: 'string?' },
    category: 'Dispatch',
    description:
      'List active Dispatch workers and jump to or float-toggle the selected block',
    id: 'dispatch.list',
    keywords: ['dispatch', 'list', 'workers', 'agents', 'float', 'jump'],
    rexActionName: 'dispatch_list',
    title: 'Dispatch: List Active Workers',
    usesInput: false,
    usesPick: true,
  },
  {
    args: { block_id: 'string?', state: 'string?' },
    category: 'Dispatch',
    description:
      'Pick a Dispatch worker and toggle its floating layer between normal and minimized',
    id: 'dispatch.toggle_float',
    keywords: ['dispatch', 'float', 'toggle', 'minimize', 'restore', 'worker'],
    rexActionName: 'dispatch_toggle_float',
    title: 'Dispatch: Toggle Worker Float',
    usesInput: false,
    usesPick: true,
  },
  {
    args: { block_id: 'string?', mode: 'string?' },
    category: 'Dispatch',
    description:
      'Pick a detached or floating Dispatch worker and attach it as a float or split',
    id: 'dispatch.attach',
    keywords: ['dispatch', 'attach', 'detached', 'float', 'split', 'pane'],
    rexActionName: 'dispatch_attach',
    title: 'Dispatch: Attach Worker',
    usesInput: false,
    usesPick: true,
  },
  {
    args: { cwd: 'string?', placement: 'string?', task: 'string?' },
    category: 'Dispatch',
    description:
      'Prompt for task and working directory and spawn a new Codex worker via Dispatch CLI',
    id: 'dispatch.spawn',
    keywords: ['dispatch', 'spawn', 'start', 'codex', 'worker', 'agent'],
    rexActionName: 'dispatch_spawn',
    title: 'Dispatch: Spawn Codex Worker',
    usesInput: true,
    usesPick: false,
  },
  {
    args: { body: 'string?', recipient: 'string?' },
    category: 'Dispatch',
    description:
      'Pick a Dispatch worker, prompt for a message body, and send a durable message',
    id: 'dispatch.message',
    keywords: ['dispatch', 'message', 'send', 'inbox', 'worker', 'agent'],
    rexActionName: 'dispatch_message',
    title: 'Dispatch: Send Message to Worker',
    usesInput: true,
    usesPick: true,
  },
  {
    args: { mode: 'string?', target: 'string?' },
    category: 'Dispatch',
    description:
      'Pick a Dispatch worker and confirm graceful or turn-boundary armed teardown',
    id: 'dispatch.stop',
    keywords: ['dispatch', 'stop', 'teardown', 'graceful', 'turn', 'boundary'],
    rexActionName: 'dispatch_stop',
    title: 'Dispatch: Stop Worker',
    usesInput: false,
    usesPick: true,
  },
  {
    args: { server: 'string?', session_id: 'string?' },
    category: 'Dispatch',
    description:
      'Toggle or open the floating Dispatch Dashboard straight into the Attention Queue triage view',
    id: 'dispatch.attention_queue',
    keywords: ['dispatch', 'attention', 'queue', 'triage', 'dashboard'],
    rexActionName: 'dispatch_attention_queue',
    title: 'Dispatch: Attention Queue',
    usesInput: false,
    usesPick: false,
  },
] as const;

export type RexPaletteSnippetOptions = Readonly<{
  actorId?: string;
  attentionLabel?: string;
  bindings?: Readonly<Partial<Record<RexPaletteCatalogId, string>>>;
  bunBin?: string;
  dbPath?: string;
  dispatchBin?: string;
  operatorReference?: string;
  paletteLuaPath: string;
  repoDir?: string;
  server?: string;
  hostId?: string;
  tuiBin?: string;
}>;

export type RexPaletteValidationResult = Readonly<{
  discoveredActions: readonly string[];
  errors: readonly string[];
  hasExecFallback: boolean;
  hasExecSession: boolean;
  hasUiInput: boolean;
  hasUiPick: boolean;
  missingCatalogIds: readonly RexPaletteCatalogId[];
  valid: boolean;
}>;

const REX_CUSTOM_ACTION_NAME_PATTERN = /^[a-z0-9_]+$/;
const ACTION_BLOCK_PATTERN =
  /rex\.action\s*\{[\s\S]*?name\s*=\s*["']([^"']+)["'][\s\S]*?\}/g;
const FORBIDDEN_LUA_CALL_PATTERN = /\b(?:io\.popen|os\.execute)\s*\(/;

const escapeLuaString = (value: string): string =>
  value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r');

/** Returns the absolute path to the canonical Amber plugin `rex/lua/dispatch/init.lua`. */
export const bundledRexAmberPluginPath = (): string =>
  fileURLToPath(new URL('../../rex/lua/dispatch/init.lua', import.meta.url));

/** Reads the canonical Amber plugin `rex/lua/dispatch/init.lua` file. */
export const loadBundledRexAmberPluginLua = (): string =>
  readFileSync(bundledRexAmberPluginPath(), 'utf-8');

/** Returns the absolute path to the backward-compat `fixtures/rex-palette/init.lua` shim. */
export const bundledRexPaletteLuaPath = (): string =>
  fileURLToPath(
    new URL('../../fixtures/rex-palette/init.lua', import.meta.url)
  );

/** Reads the canonical Rex palette Lua module (`rex/lua/dispatch/init.lua`). */
export const loadBundledRexPaletteLua = (): string =>
  loadBundledRexAmberPluginLua();

/** Looks up a palette action spec by either its `dispatch.*` catalog ID or `dispatch_*` Rex action name. */
export const findRexPaletteAction = (
  idOrRexName: string
): RexPaletteActionSpec | undefined =>
  REX_PALETTE_ACTIONS.find(
    (entry) => entry.id === idOrRexName || entry.rexActionName === idOrRexName
  );

/**
 * Generates an opt-in Lua snippet for a user's `~/.config/rex/init.lua` that
 * loads Dispatch's palette actions via `dofile(...)` with optional overrides
 * and key bindings.
 */
export const renderRexPaletteSnippet = (
  options: RexPaletteSnippetOptions
): string => {
  const configLines: string[] = [];
  const pushStringField = (key: string, value: string | undefined): void => {
    if (value !== undefined && value.length > 0) {
      configLines.push(`  ${key} = "${escapeLuaString(value)}",`);
    }
  };

  pushStringField('bun_bin', options.bunBin);
  pushStringField('repo_dir', options.repoDir);
  pushStringField('dispatch_bin', options.dispatchBin);
  pushStringField('tui_bin', options.tuiBin);
  pushStringField('host_id', options.hostId);
  pushStringField('db_path', options.dbPath);
  pushStringField('server', options.server);
  pushStringField('actor_id', options.actorId);
  pushStringField('operator_reference', options.operatorReference);
  pushStringField('attention_label', options.attentionLabel);

  const lines: string[] = [
    '-- Opt-in Dispatch Next Rex palette actions (do not auto-edit ~/.config/rex/init.lua)',
  ];
  if (configLines.length > 0) {
    lines.push('DISPATCH_REX_PALETTE = {', ...configLines, '}', '');
  }
  lines.push(`dofile("${escapeLuaString(options.paletteLuaPath)}")`);

  if (options.bindings !== undefined) {
    const bindingLines: string[] = [];
    for (const action of REX_PALETTE_ACTIONS) {
      const chord = options.bindings[action.id];
      if (chord !== undefined && chord.length > 0) {
        bindingLines.push(
          `rex.bind("${escapeLuaString(chord)}", "${action.rexActionName}")`
        );
      }
    }
    if (bindingLines.length > 0) {
      lines.push('', ...bindingLines);
    }
  }

  return `${lines.join('\n')}\n`;
};

const extractActionNames = (source: string): string[] => {
  const names: string[] = [];
  ACTION_BLOCK_PATTERN.lastIndex = 0;
  let match = ACTION_BLOCK_PATTERN.exec(source);
  while (match !== null) {
    const [, captured] = match;
    if (captured !== undefined) {
      names.push(captured);
    }
    match = ACTION_BLOCK_PATTERN.exec(source);
  }
  return names;
};

/**
 * Validates that a Rex Lua palette module registers all 7 Dispatch catalog
 * actions with Rex 1.0.1-legal action names, uses `rex.ui.pick` /
 * `rex.ui.input` and `rex.exec.session` / `rex.exec`, and avoids forbidden
 * `io.popen` / `os.execute` calls.
 */
export const validateRexPaletteLua = (
  source: string
): RexPaletteValidationResult => {
  const discoveredActions = extractActionNames(source);
  const discoveredSet = new Set(discoveredActions);
  const errors: string[] = [];

  for (const actionName of discoveredActions) {
    if (!REX_CUSTOM_ACTION_NAME_PATTERN.test(actionName)) {
      errors.push(
        `Invalid Rex custom action name "${actionName}": Rex 1.0.1 allows only [a-z0-9_]+ without dots`
      );
    }
  }

  const missingCatalogIds: RexPaletteCatalogId[] = [];
  for (const spec of REX_PALETTE_ACTIONS) {
    if (!discoveredSet.has(spec.rexActionName)) {
      missingCatalogIds.push(spec.id);
      errors.push(
        `Missing required Rex palette action "${spec.rexActionName}" for catalog ID "${spec.id}"`
      );
    }
  }

  const hasUiPick = source.includes('rex.ui.pick');
  const hasUiInput = source.includes('rex.ui.input');
  const hasExecSession = source.includes('rex.exec.session');
  const hasExecFallback = /\brex\.exec\s*\(/.test(source);

  if (!hasUiPick) {
    errors.push('Palette Lua must use rex.ui.pick for interactive selection');
  }
  if (!hasUiInput) {
    errors.push('Palette Lua must use rex.ui.input for text input prompts');
  }
  if (!hasExecSession) {
    errors.push('Palette Lua should prefer rex.exec.session for CLI execution');
  }
  if (!hasExecFallback) {
    errors.push('Palette Lua should fall back to rex.exec when needed');
  }
  if (FORBIDDEN_LUA_CALL_PATTERN.test(source)) {
    errors.push(
      'Palette Lua must not call io.popen or os.execute (disallowed by Rex)'
    );
  }

  return {
    discoveredActions,
    errors,
    hasExecFallback,
    hasExecSession,
    hasUiInput,
    hasUiPick,
    missingCatalogIds,
    valid: errors.length === 0,
  };
};
