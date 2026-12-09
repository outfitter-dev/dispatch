# Live Dispatch Overview TUI, Floating Dashboard, and Artifacts

[DIS-149](https://linear.app/outfitter/issue/DIS-149) adds a live Dispatch overview TUI tab built on Vercel Labs' [`tui`](https://tui-sdk.dev) SDK (`tui@0.4.1`), a one-action floating Dashboard toggle for any Rex session, bounded artifact extraction, and hierarchical OSC 7501 / signed OSC 7577 terminal integration.

## Overview TUI tab

Run the TUI directly or launch it as the starter pane of a Dispatch-owned Rex workspace:

```sh
bun bin/tui.ts --server unix:///absolute/path/to/rex.sock --station-id "$station_id"
```

`createRexWorkspaceClient(server, { starterCommand })` in `src/runtime/rex-client.ts` retains `/usr/bin/true` as the default starter command for non-interactive workspaces and tests, while allowing callers to launch `bin/tui.ts` directly inside the `dispatch` session starter pane.

Because the TUI is built on `tui` + `tui/agent`, `bun bin/tui.ts mcp` also exposes the live TUI over MCP via `agentServer({ name: 'dispatch-tui' })`.

### Priority groups and seen/unseen completion semantics

Managed and observed agents are grouped in strict priority order:

1. **Needs you** — `blocked` (with optional `permission` / `question` / `auth` kind) followed by `error`.
2. **Working** — actively running agents (with progress percentage when reported).
3. **Done** — agents with an unseen completion (`completionSeq > lastSeenCompletionSeq`).
4. **Idle** — idle, exited, unknown, or already-seen completed agents.

Passive reads (periodic refreshes, `r`, `j`/`k` cursor movement, and `Tab` log/artifact toggles) never advance `lastSeenCompletionSeq`. Explicitly focusing an agent (`Enter` / `f` floating toggle or `s` split placement) marks its current `completionSeq` seen and reclassifies it from **Done** to **Idle** until a newer completion arrives.

### Responsive layout and keybindings

The `tui` view adapts across three widths (`wide >= 100`, `medium 72–99`, `compact < 72`):

- `j` / `k` / `↑` / `↓` — move selection in the focused roster or scroll the detail viewport (passive).
- `Enter` / `f` — surface the selected agent's live Rex block in a floating layer (`createRexBlockLifecycleClient().attach({ mode: 'float', layerState: 'toggle' })`) and mark `completionSeq` seen.
- `s` — place the selected agent's live Rex block in a split beside the starter/anchor pane and mark `completionSeq` seen.
- `Tab` — toggle the detail pane between bounded **Logs** (events + inbox snippets) and **Artifacts**.
- `d` / `Esc` — in compact (`< 72` cols) single-pane mode, drill into detail and return to the roster.
- `r` — refresh immediately (passive).
- `q` / `Ctrl+C` — exit cleanly, clearing OSC 7577 and OSC 7501 child records.

### Bounded artifact extraction

`src/tui/artifacts.ts` extracts deduplicated, bounded artifacts (default cap 32 per agent) from message bodies, replies, and event summaries:

- **PRs** — GitHub PR URLs (`https://github.com/<owner>/<repo>/pull/<n>`), repo-qualified refs (`owner/repo#123`), and bare PR numbers (`#123`), deduplicated against URL matches.
- **Linear issues** — Linear URLs and team keys (`DIS-149`, `POST-54`, etc.), filtering common technical identifiers (`UTF-8`, `SHA-256`, `OSC-7501`, etc.).
- **Outpost threads** — Outpost URLs (`/threads/<id>`), `outpost:thread/<id>` / `outpost:<id>` URIs, and `thr_*` tokens.
- **Local file paths** — absolute and relative file paths (with optional `:line` / `#Lstart-Lend` suffixes), masked against URL paths so URL segments are never misclassified as local files.

## Floating Dashboard toggle

Toggle a full-size floating Dispatch Dashboard layer (`session.new_layer` / `session.set_layer_state` `normal` ↔ `minimized`) from any Rex session:

```sh
bun bin/tui.ts toggle-dashboard \
  --server unix:///absolute/path/to/rex.sock \
  --session-id "$session_id" \
  --json
```

If no `dispatch-dashboard` floating layer exists in the target session, `toggleFloatingDashboard` creates one (`{ x: 0.03, y: 0.03, w: 0.94, h: 0.94 }`) running `bin/tui.ts`. Repeating the command toggles the existing layer between `minimized` and `normal` without restarting the TUI process.

### Optional Rex `init.lua` hotkey example

Operators can optionally bind a single hotkey in their own `~/.config/rex/init.lua` (Dispatch never edits `~/.config/rex/init.lua` automatically):

```lua
rex.action("dispatch.toggle_dashboard", function(ctx)
  rex.exec({
    "/opt/homebrew/bin/bun",
    "/absolute/path/to/dispatch-next/bin/tui.ts",
    "toggle-dashboard",
    "--server",
    ctx.server,
    "--session-id",
    ctx.session_id,
  })
end)

rex.bind("cmd+shift+d", "dispatch.toggle_dashboard")
```

## Hierarchical OSC 7501 status

`src/tui/osc.ts` emits colon-separated Rex OSC 7501 sequences on stdout:

- Root overview tab record: `\x1b]7501;state=<state>:app=dispatch:msg=<b64>\x1b\\` (stays `working` while any child agent is actively working so sibling blocked agents do not hide active progress).
- Hierarchical child records: `\x1b]7501;id=<agent-id>:state=<state>[:kind=<attention>][:progress=<0..100>][:title=<b64>][:msg=<b64>]\x1b\\`.
- Departed child records emit `\x1b]7501;id=<agent-id>:state=clear\x1b\\`.

## OSC 7577 self-resume and opt-in Rex trust rule

When `OSC7577_TOKEN` is present in the terminal environment, `bin/tui.ts` signs and emits an OSC 7577 self-resume report on startup (and a signed `clear=1` report on clean exit) using `SHA-256(body + ":" + OSC7577_TOKEN)`. When `OSC7577_TOKEN` is absent, emission is safely skipped. The token value is never logged, serialized, or displayed.

Rex ignores self-resume reports unless the operator explicitly trusts the command in `~/.config/rex/init.lua`. Operators who want Rex session restore to relaunch the Dispatch overview TUI automatically can add an opt-in trust rule manually (Dispatch never modifies `~/.config/rex/init.lua`):

```lua
-- Opt-in Rex OSC 7577 resume rule for the Dispatch overview TUI
rex.set("resume.trust.dispatch-tui", {
  command = {
    "/opt/homebrew/bin/bun",
    "/absolute/path/to/dispatch-next/bin/tui.ts",
  },
  flags = {
    ["--server"] = { "keep", values = 1 },
    ["--station-id"] = { "keep", values = 1 },
    ["--session-id"] = { "keep", values = 1 },
    ["--db"] = { "keep", values = 1 },
    ["--poll-ms"] = { "keep", values = 1 },
  },
})
```

Validate with `rex config check` and apply with `rex config reload`.

## Verification evidence

- **Unit and headless TUI (`__tests__/tui-dashboard.test.ts`)**: Verified priority grouping, passive vs explicit-focus `completionSeq` semantics, artifact extraction and bounds, official Rex OSC 7577 test vectors and redaction, hierarchical OSC 7501 formatting, and interactive `tui` `createTestApp` navigation, tab switching, responsive `wide`/`medium`/`compact` resizing, and float/split surfacing.
- **Isolated `radio-test` Rex acceptance (`__tests__/tui-dashboard.test.ts`)**: Verified against an ephemeral `rex server run` instance (`--restore=false --config /dev/null`) that launching `bin/tui.ts` via `createRexWorkspaceClient(endpoint, { starterCommand })` emits live root `app=dispatch` and hierarchical `blocked:permission` / `working` child OSC 7501 records readable via `com.superlogical.terminal.program_status`, and that `toggleFloatingDashboard` creates, minimizes, and restores a floating Dashboard layer in a separate isolated session.
