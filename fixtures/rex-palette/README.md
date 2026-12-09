# Opt-in Rex Command Palette Actions (`DIS-151`)

`fixtures/rex-palette/init.lua` defines seven Dispatch Next custom actions for Rex 1.0.1's command palette using Rex's official Lua API (`rex.action`, `rex.ui.pick`, `rex.ui.input`, `rex.exec.session` with `rex.exec` fallback, `rex.session`, `rex.block`, and `rex.client`).

Dispatch **never** edits `~/.config/rex/init.lua` automatically. To enable these actions, wire them into your own `~/.config/rex/init.lua` with `dofile(...)`.

## Opt-in Setup

Add the following snippet to `~/.config/rex/init.lua` (adjust paths to your local checkout):

```lua
DISPATCH_REX_PALETTE = {
  bun_bin = "/opt/homebrew/bin/bun",
  repo_dir = "/absolute/path/to/dispatch-next",
  -- Required for `dispatch_spawn`:
  station_id = "st_01...",
  -- Required for `dispatch_message` (explicit local sender, never inferred from recipient):
  actor_id = "rs_01...",
  -- Optional explicit overrides:
  -- db_path = "/absolute/path/to/dispatch.sqlite",
  -- server = "unix:///absolute/path/to/rex.sock",
  -- operator_reference = "rex-palette",
  -- attention_label = "dispatch-attention-queue",
}

dofile("/absolute/path/to/dispatch-next/fixtures/rex-palette/init.lua")

-- Optional hotkeys (custom actions never use dots in Rex 1.0.1):
rex.bind("cmd+shift+a", "dispatch_attention_queue")
rex.bind("cmd+shift+l", "dispatch_list")
```

Validate your config and reload the Rex server:

```sh
rex config check
rex config reload
```

You can also generate this snippet programmatically via `renderRexPaletteSnippet(...)` in `src/runtime/rex-palette.ts`.

## Action Catalog

> **Rex 1.0.1 naming note**: Rex reserves dotted names (such as `pane.split` or `session.select`) for client and block actions; `rex config check` rejects dotted names inside `rex.action`. Each action registers the Rex-legal underscore name (`dispatch_*`) corresponding to its canonical Dispatch catalog ID (`dispatch.*`).

| Catalog ID | Rex `rex.action` Name | Command Palette Title | Interactive Prompts |
| --- | --- | --- | --- |
| `dispatch.list` | `dispatch_list` | Dispatch: List Active Workers | `rex.ui.pick` |
| `dispatch.toggle_float` | `dispatch_toggle_float` | Dispatch: Toggle Worker Float | `rex.ui.pick` |
| `dispatch.attach` | `dispatch_attach` | Dispatch: Attach Worker | `rex.ui.pick` (worker + float/split) |
| `dispatch.spawn` | `dispatch_spawn` | Dispatch: Spawn Codex Worker | `rex.ui.input` (task + cwd) |
| `dispatch.message` | `dispatch_message` | Dispatch: Send Message to Worker | `rex.ui.pick` + `rex.ui.input` |
| `dispatch.stop` | `dispatch_stop` | Dispatch: Stop Worker | `rex.ui.pick` (worker + teardown mode) |
| `dispatch.attention_queue` | `dispatch_attention_queue` | Dispatch: Attention Queue | None (toggles floating Attention Queue TUI) |

## Broadcast Prompt Semantics

All interactive prompts call `rex.ui.pick` and `rex.ui.input` directly inside each action's `run` function (never wrapped in `pcall`/`xpcall`). Rex broadcasts those prompts to every eligible connected Rex app (Mac and iOS); the first answer wins and closes the prompt everywhere, and cancelling on any device cancels cleanly across all devices.

Every action also accepts its inputs as named `args` so scripts and CLI invocations can run non-interactively:

```sh
rex do dispatch_toggle_float block_id=block:abc123
rex do dispatch_attention_queue server=unix:///path/to/rex.sock
```
