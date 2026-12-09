# Dispatch Rex Plugin (Amber)

`rex/lua/dispatch/init.lua` packages Dispatch's seven Rex command-palette actions as a first-class [Amber](https://github.com/superlogical/amber) plugin.

Dispatch **never** edits `~/.config/rex/init.lua` automatically.

## Installation (Amber)

Add Dispatch to `plugins` inside `amber.setup({ ... })` in `~/.config/rex/init.lua`:

```lua
local amber = dofile("/opt/homebrew/opt/amber-rex/libexec/amber.lua")

amber.setup({
  plugins = {
    { "outfitter-dev/dispatch", main = "dispatch", opts = {} },
  },
})

-- Optional hotkeys (custom actions use underscores in Rex 1.0.1):
rex.bind("cmd+shift+a", "dispatch_attention_queue")
rex.bind("cmd+shift+l", "dispatch_list")
```

Install the plugin, validate your Rex configuration, and reload:

```sh
amber install
rex config check
rex config reload
```

### Local Development Checkout

To load a local checkout instead of a GitHub install:

```lua
amber.setup({
  plugins = {
    {
      "outfitter-dev/dispatch",
      path = "/absolute/path/to/dispatch-next",
      main = "dispatch",
      opts = {
        repo_dir = "/absolute/path/to/dispatch-next",
        host_id = "ho_01...",
        actor_id = "rs_01...",
      },
    },
  },
})
```

### Manual Loading (Without Amber)

`require("dispatch")` has zero top-level side effects; call `setup(opts, ctx)` explicitly:

```lua
local dispatch = dofile("/absolute/path/to/dispatch-next/rex/lua/dispatch/init.lua")
dispatch.setup({
  host_id = "ho_01...",
  actor_id = "rs_01...",
})
```

## Plugin Options (`opts`)

All fields are optional; most also fall back to environment variables.

| Option | Type | Default | Env Fallback | Description |
| --- | --- | --- | --- | --- |
| `dispatch_bin` | `string \| string[]` | `"dispatch"` (or `{ bun_bin, repo_dir .. "/bin/cli.ts" }` when `repo_dir` is set) | `DISPATCH_BIN` | Executable or argv prefix for the Dispatch CLI. |
| `host_id` | `string` | `nil` | `DISPATCH_HOST_ID`, `DISPATCH_STATION_ID` | Default Dispatch host ID (`station_id` accepted as legacy alias). Required for `dispatch_spawn` unless passed as an action arg. |
| `db_path` | `string` | `nil` | `DISPATCH_DB_PATH`, `DISPATCH_NEXT_DB` | Custom SQLite database path propagated via `DISPATCH_NEXT_DB` and `--db`. |
| `server` | `string` | `nil` | `DISPATCH_REX_SERVER`, `REX_SERVER` | Rex server endpoint (e.g. `unix:///path/to/rex.sock`) for `dispatch_attention_queue`. |
| `actor_id` | `string` | `nil` | `DISPATCH_ACTOR_ID` | Explicit sender actor ID for `dispatch_message` (never inferred from recipient). |
| `operator_reference` | `string` | `"rex-palette"` | — | Operator audit reference passed to mutating CLI commands (`--operator-reference`). |
| `attention_label` | `string` | `"dispatch-attention-queue"` | — | Floating layer label used by `dispatch_attention_queue` (kept distinct from `dispatch-dashboard`). |
| `float_bounds` | `{ x, y, w, h }` | `{ x = 0.08, y = 0.08, w = 0.84, h = 0.84 }` | — | Normalized floating window bounds for worker floats. |
| `timeout_seconds` | `number` | `15` | — | Timeout in seconds for `rex.exec.session` / `rex.exec` CLI invocations. |
| `bun_bin` | `string` | `"bun"` | `DISPATCH_BUN_BIN` | Bun executable used with `repo_dir` or explicit `tui_bin`. |
| `repo_dir` | `string` | `nil` | `DISPATCH_REPO_DIR` | Local repository root; when set without `dispatch_bin`, runs `{ bun_bin, repo_dir .. "/bin/cli.ts" }`. |
| `tui_bin` | `string` | `nil` | — | Optional override for a standalone TUI entry point; otherwise `dispatch_attention_queue` uses the unified `dispatch dashboard` subcommand. |

## Registered Actions

> **Rex 1.0.1 naming note**: Rex reserves dotted names (such as `pane.split` or `session.select`) for client and block actions and rejects them in `rex.action`. Each action registers the Rex-legal `dispatch_*` name corresponding to its canonical Dispatch catalog ID (`dispatch.*`) and exposes `title`, `description`, and typed `args` for Rex's palette and Amber's `A` actions view.

| Rex Action Name | Catalog ID | Title | Args | Interactive Prompts |
| --- | --- | --- | --- | --- |
| `dispatch_list` | `dispatch.list` | Dispatch: List Active Workers | `block_id?` | `rex.ui.pick` |
| `dispatch_toggle_float` | `dispatch.toggle_float` | Dispatch: Toggle Worker Float | `block_id?, state?` | `rex.ui.pick` |
| `dispatch_attach` | `dispatch.attach` | Dispatch: Attach Worker | `block_id?, mode?` | `rex.ui.pick` (worker + float/split) |
| `dispatch_spawn` | `dispatch.spawn` | Dispatch: Spawn Codex Worker | `cwd?, host_id?, placement?, task?` | `rex.ui.input` (task + cwd) |
| `dispatch_message` | `dispatch.message` | Dispatch: Send Message to Worker | `actor_id?, body?, recipient?` | `rex.ui.pick` + `rex.ui.input` |
| `dispatch_stop` | `dispatch.stop` | Dispatch: Stop Worker | `conversation_id?, expected_block_id?, expected_instance_id?, expected_process_generation?, expected_process_pid?, expected_session_id?, host_id?, mode?, target?` | `rex.ui.pick` (worker + teardown mode) |
| `dispatch_attention_queue` | `dispatch.attention_queue` | Dispatch: Attention Queue | `server?, session_id?` | None (toggles floating Attention Queue via `dispatch dashboard`) |

## Broadcast Prompt Semantics & CLI Usage

All interactive prompts call `rex.ui.pick` and `rex.ui.input` directly inside each action's `run` function (never wrapped in `pcall`/`xpcall`). Rex broadcasts those prompts to all eligible connected Rex apps (Mac and iOS); the first answer or cancellation settles everywhere.

Every action also accepts named arguments for non-interactive invocation:

```sh
rex do dispatch_toggle_float block_id=block:abc123
rex do dispatch_attention_queue server=unix:///path/to/rex.sock
```
