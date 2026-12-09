# Opt-in Rex Command Palette Actions (`DIS-151` / `DIS-163`)

> **Amber Plugin Recommended**: The canonical Dispatch Rex plugin now lives at [`rex/lua/dispatch/init.lua`](../../rex/lua/dispatch/init.lua) (see [`rex/README.md`](../../rex/README.md)). `fixtures/rex-palette/init.lua` is kept as a lightweight backward-compatibility shim for existing `dofile(...)` setups.

Dispatch **never** edits `~/.config/rex/init.lua` automatically.

## Recommended: Amber Setup

Add Dispatch to `amber.setup({ plugins = { ... } })` in `~/.config/rex/init.lua`:

```lua
{ "outfitter-dev/dispatch", main = "dispatch", opts = {} }
```

Then run:

```sh
amber install
rex config check
rex config reload
```

See [`rex/README.md`](../../rex/README.md) for all `opts` fields, defaults, local checkout config, and the full 7-action catalog.

## Legacy `dofile(...)` Setup (Backward-Compatible Shim)

`fixtures/rex-palette/init.lua` delegates directly to `rex/lua/dispatch/init.lua` with `_G.DISPATCH_REX_PALETTE`:

```lua
DISPATCH_REX_PALETTE = {
  bun_bin = "/opt/homebrew/bin/bun",
  repo_dir = "/absolute/path/to/dispatch-next",
  -- Required for `dispatch_spawn`:
  host_id = "ho_01...",
  -- Required for `dispatch_message` (explicit local sender, never inferred from recipient):
  actor_id = "rs_01...",
  -- Optional explicit overrides:
  -- dispatch_bin = "dispatch",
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
| `dispatch.attention_queue` | `dispatch_attention_queue` | Dispatch: Attention Queue | None (toggles floating Attention Queue TUI via `dispatch dashboard`) |

## Broadcast Prompt Semantics

All interactive prompts call `rex.ui.pick` and `rex.ui.input` directly inside each action's `run` function (never wrapped in `pcall`/`xpcall`). Rex broadcasts those prompts to every eligible connected Rex app (Mac and iOS); the first answer wins and closes the prompt everywhere, and cancelling on any device cancels cleanly across all devices.

Every action also accepts its inputs as named `args` so scripts and CLI invocations can run non-interactively:

```sh
rex do dispatch_toggle_float block_id=block:abc123
rex do dispatch_attention_queue server=unix:///path/to/rex.sock
```
