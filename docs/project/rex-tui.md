# Live Dispatch Overview TUI, Floating Dashboard, and Artifacts

[DIS-149](https://linear.app/outfitter/issue/DIS-149) adds a live Dispatch overview TUI tab built on Vercel Labs' [`tui`](https://tui-sdk.dev) SDK (`tui@0.4.1`) and mounted as the `tui` surface of the Dispatch topo through `@ontrails/vercel-tui` ([DIS-176](https://linear.app/outfitter/issue/DIS-176)), a one-action floating Dashboard toggle for any Rex session, bounded artifact extraction, and hierarchical OSC 7501 / signed OSC 7577 terminal integration.

## Overview TUI tab

Run the TUI in the current terminal:

```sh
bun bin/tui.ts --server unix:///absolute/path/to/rex.sock --station-id "$station_id"
```

The dashboard needs the Dispatch store to start. It creates a store that does not exist yet, so a mistyped `--db` path shows an empty dashboard. If the store cannot be opened, the command prints why and exits with 1. A store that fails later is shown as a warning while the dashboard keeps trying.

### The Dispatch tab

The Dispatch-owned Rex session starts without a window. The TUI can have a tab of its own there, labeled `Dispatch` ([DIS-174](https://linear.app/outfitter/issue/DIS-174)):

- `dispatch tui --tab` opens it from any terminal, creating the session if needed.
- `dispatch tui` typed inside the Dispatch session does the same. Everywhere else it runs in the current terminal.
- `dispatch tui --here` always runs in the current terminal.
- [`workspace.tuiTab`](rex-workspace.md#workspace-settings) set to `always` opens it whenever Dispatch ensures the workspace. `never` turns off the behavior inside the session.

There is one such tab. A second request brings the open one forward, even if you renamed the tab. Quitting the TUI closes it, and the session stays.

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
- `!` / `t` — toggle/open the **Attention Queue** triage view for waiting approvals, questions, and agent-proposed completions.
- `Enter` / `f` — surface the selected agent's live Rex block in a floating layer and mark `completionSeq` seen.
- `s` — place the selected agent's live Rex block in a split beside the starter/anchor pane, or in its own window when the session has none, and mark `completionSeq` seen.
- `Tab` — toggle the detail pane between bounded **Logs** (events + inbox snippets) and **Artifacts**.
- `d` / `Esc` — in compact (`< 72` cols) single-pane mode, drill into detail and return to the roster.
- `r` — refresh immediately (passive).
- `q` / `Ctrl+C` — exit cleanly, clearing OSC 7577 and OSC 7501 child records.

A block in the Dispatch-owned session is attached through the `runtime.agent.attach` trail, with the same checks as the CLI and MCP. An observed agent in another Rex session, or behind another `--server`, is attached directly, because that trail only covers the owned workspace.

### Bounded artifact extraction

`src/tui/artifacts.ts` extracts deduplicated, bounded artifacts (default cap 32 per agent) from message bodies, replies, and event summaries:

- **PRs** — GitHub PR URLs (`https://github.com/<owner>/<repo>/pull/<n>`), repo-qualified refs (`owner/repo#123`), and bare PR numbers (`#123`), deduplicated against URL matches.
- **Linear issues** — Linear URLs and team keys (`DIS-149`, `POST-54`, etc.), filtering common technical identifiers (`UTF-8`, `SHA-256`, `OSC-7501`, etc.).
- **Outpost threads** — Outpost URLs (`/threads/<id>`), `outpost:thread/<id>` / `outpost:<id>` URIs, and `thr_*` tokens.
- **Local file paths** — absolute and relative file paths (with optional `:line` / `#Lstart-Lend` suffixes), masked against URL paths so URL segments are never misclassified as local files.

## Attention Queue triage (`DIS-150`)

[DIS-150](https://linear.app/outfitter/issue/DIS-150) adds a single-hotkey **Attention Queue** triage mode (`!` or `t` from Overview) backed by durable SQLite tables (`attention_queue_items` and `attention_queue_resolutions` in `src/tui/attention-queue.ts`, created with `CREATE TABLE IF NOT EXISTS ... STRICT`).

### Urgency/impact ordering

Pending items are sorted strictly by:

1. **Kind** — `approval` → `question` → `completion` (agent-proposed completion).
2. **Impact weight** — higher `impact` first. Values outside 0–100 are clamped to that range.
3. **Age** — oldest `createdAt` first (tie-broken by item `id`).

Several dashboards can share one store. If the store is locked or unreadable during a poll, the dashboard keeps the last snapshot, shows `Refresh failed: …` in the footer, and tries again on the next poll. A decision that could not be recorded stays pending.

Each item renders who is asking (agent label, provider, conversation ID, pinned binding generation, and live Rex block ID when present), pinned context/diff/command summary, a SHA-256 content/scope digest preview (`sha256:...`), and valid single-keystroke choices. The context wraps by terminal cells and scrolls, so the whole pinned scope can be read. Invisible and text-direction characters are shown as code points such as `<U+202E>`.

### Attention Queue hotkeys and auto-advance

- `a` — **Approve** a pending `approval` item using its currently previewed SHA-256 digest.
- `1`–`9` — **Answer** a pending `question` item with the corresponding numbered choice.
- `c` — **Confirm** an agent-proposed `completion` item.
- `f` / `Enter` — open a live Rex floating layer for the asking worker.
- `s` — **Skip** the current item without delivering a decision to the worker.
- `j` / `k` / `↑` / `↓` — move between pending queue items.
- `Esc` / `t` / `!` — return to the Dashboard Overview.

Resolving (`a`, `1`–`9`, `c`) clears the worker's blocked indicator (emitting updated hierarchical OSC 7501 child status when no blocking items remain for that agent) and immediately auto-advances selection to the next waiting item.

### Digest pinning, generation-bound one-time delivery, and completion vs ACK

- **Deterministic SHA-256 digest pinning**: `computeAttentionDigest({ kind, summary, context, choices, targetGeneration })` pins the exact previewed command, diff/context, choices, and worker generation. `resolveAttentionItem` requires `expectedDigest` whenever `kind === 'approval'` or `requiresDigestPin === true`. If the worker mutates content, context, choices, or generation between preview and confirmation, resolution is refused with a typed `stale_digest` conflict containing the refreshed item and new digest; the TUI surfaces a `! SCOPE CHANGED` banner and refreshes the preview for explicit re-confirmation.
- **Generation-bound one-time delivery**: Non-skip resolutions verify that `targetGeneration` still matches the worker's active `IdentityStore` binding generation (failing closed with `generation_mismatch` if generation changed) and deliver the decision once via `InboxStore` (idempotency key `attention-resolve:<itemId>:gen:<targetGeneration>`) or an injected delivery callback. A unique constraint on `delivery_idempotency_key` and atomic claim state prevent double delivery.
- **Proposed completions distinct from delivery ACK**: Agent-proposed completions remain pending until confirmed with `c`, which writes a distinct `completion_confirmed` row in `attention_queue_resolutions` without mutating `inbox_message_facts` (`ack` / `read` / `reply`).

## Floating Dashboard toggle

Toggle a full-size floating Dispatch Dashboard layer (`session.new_layer` / `session.set_layer_state` `normal` ↔ `minimized`) from any Rex session:

```sh
bun bin/tui.ts toggle-dashboard \
  --server unix:///absolute/path/to/rex.sock \
  --session-id "$session_id" \
  --json
```

If no `dispatch-dashboard` floating layer exists in the target session, `toggleFloatingDashboard` creates one (`{ x: 0.03, y: 0.03, w: 0.94, h: 0.94 }`) running `bin/tui.ts`. Repeating the command toggles the existing layer between `minimized` and `normal` without restarting the TUI process.

The Dispatch session starts without a window, so it has nothing to float a layer over. There the same command opens or focuses the labeled Dispatch tab instead, and the receipt has `"action": "opened"` with a null `layerId`. Once that tab is open the session has a window, so running the command again floats a dashboard over it. Any other session without a window is refused.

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

`src/tui/osc.ts` decides which agents to report, and `@ontrails/tui` formats the colon-separated Rex OSC 7501 sequences for stdout:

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

## Rex Command Palette Actions (`fixtures/rex-palette/init.lua`)

[DIS-151](https://linear.app/outfitter/issue/DIS-151) ships an opt-in Rex Lua palette module at `fixtures/rex-palette/init.lua` (with helper catalog and snippet generator in `src/runtime/rex-palette.ts` and setup guide in `fixtures/rex-palette/README.md`). Dispatch never auto-edits `~/.config/rex/init.lua`; operators load it explicitly via `dofile("/absolute/path/to/dispatch-next/fixtures/rex-palette/init.lua")`.

- **Seven named `rex.action` entries** (using Rex 1.0.1-legal `[a-z0-9_]+` action names): `dispatch_list`, `dispatch_toggle_float`, `dispatch_attach`, `dispatch_spawn`, `dispatch_message`, `dispatch_stop`, and `dispatch_attention_queue`.
- **Multi-device `rex.ui.pick` / `rex.ui.input` broadcast**: Prompts broadcast to eligible connected Rex apps (Mac/iOS) so the first answer or cancellation settles everywhere. Commands execute via `rex.exec.session` (with `rex.exec` fallback) so remote sessions run against the host owning the repository.

## Guarded Agent-to-Human Attention Handoff (`src/runtime/attention-handoff.ts`)

`handoffAttentionToHuman` allows an orchestrating agent to surface a specific live worker pane on the operator's Rex client safely:

1. **Workspace & block authority**: Requires `confirm: true`, non-empty `requestedBy` / `reason`, an owned Rex workspace (`getOwnedRexWorkspace`), and an active managed block or authorized workspace session.
2. **Server-side state tracked by `block_id`**: Attaches/un-minimizes the live block and focuses it server-side via `target.resolve` (transfer-safe across sessions).
3. **Decoupled single-shot client surfacing**: Invokes `client.perform` (`session.select` or explicit `clientAction`) once via `client.list` → `client.inspect` → `client.perform`, recording an explicit `clientSurface` receipt (`performed | timed_out | unavailable | unsupported_action | skipped | failed`, `retried: false`). Timeouts are **never retried**, avoiding duplicate opens when a slow client completes after timeout.
4. **Durable audit trail**: Persists every handoff to `managed_attention_handoffs` in SQLite.

## Evaluation: Should Dispatch Connect as a Custom Rex Client Answering `client.reply`?

We evaluated whether the Dispatch worker daemon should maintain a persistent custom Rex client connection that advertises custom actions and answers `client_perform_requested` events via `client.reply`.

| Dimension | Custom `client.reply` daemon | Phase 1 Lua `init.lua` + CLI/MCP (Chosen) |
| --- | --- | --- |
| **Command plane** | Any Rex client (Mac/iOS) can invoke Dispatch actions via `client.perform` without local CLI execution | Named `rex.action` entries in `init.lua` run on the Rex server host via `rex.exec.session` / `rex.exec` |
| **Lifecycle & reconnect** | Requires maintaining a separate persistent custom-client session, heartbeat/reconnect state, and action-catalog registration alongside the `rex events` stream | Zero extra persistent client connection; Rex server already owns `init.lua` action routing and `rex.ui` multi-device broadcast |
| **Trust & failure modes** | `client.perform` timeouts can still complete asynchronously (`retried: false`), and advertising write actions on a shared Rex server expands the client-facing mutation surface | Dispatch keeps write authority behind explicit operator CLI/MCP trails and workspace ownership checks; `init.lua` is explicitly opt-in |
| **Remote Mac ↔ iOS support** | Valuable if an iOS client needs to trigger actions on a headless daemon running on a different host than the Rex server | Covered in Phase 1 whenever Rex server runs on the worker host (Mac Mini) via `rex.exec.session` |

**Decision:** Do **not** connect the Dispatch daemon as a custom `client.reply` Rex client in Phase 1. Server-hosted `init.lua` actions with `rex.exec.session` + `rex.ui.pick`/`input` broadcast already reach Mac and iOS Rex apps without adding a second persistent client lifecycle or widening the mutation surface. Revisit a narrow, read-only or confirmation-gated `client.reply` adapter in Phase 2 only if Dispatch runs on a separate host from the Rex server and cannot be reached through `rex.exec.session` or `rex forward`.

## Verification evidence

- **Unit and headless TUI (`__tests__/tui-dashboard.test.ts`)**: Verified priority grouping, passive vs explicit-focus `completionSeq` semantics, artifact extraction and bounds, official Rex OSC 7577 test vectors and redaction, hierarchical OSC 7501 formatting, and interactive `tui` `createTestApp` navigation, tab switching, responsive `wide`/`medium`/`compact` resizing, and float/split surfacing.
- **Attention Queue store and interactive triage (`__tests__/attention-queue.test.ts`)**: Verified urgency/impact sorting, deterministic SHA-256 digest pinning (`stale_digest` refusal and re-prompt banner on scope mutation), generation-bound one-time delivery via `InboxStore` (failing closed on generation change and preventing double delivery), separation of `completion_confirmed` from `inbox_message_facts` ACK rows, and single-keystroke `createTestApp` triage (`!`/`t`, `a`, `1`–`9`, `c`, `s`, `f`, `Esc`) with auto-advance and OSC 7501 blocked clearing.
- **Rex palette & guarded attention handoff (`__tests__/rex-palette-handoff.test.ts`)**: Verified all 7 named `rex.action` entries, `rex.ui.pick`/`input` usage, live `rex server run --config fixtures/rex-palette/init.lua` config load with zero Lua errors, decoupled single-shot `client.perform` (`retried: false` on timeout), and durable `managed_attention_handoffs` audit persistence in `radio-test`.
- **Isolated `radio-test` Rex acceptance (`__tests__/tui-dashboard.test.ts`, `__tests__/attention-queue.test.ts`, `__tests__/rex-palette-handoff.test.ts`)**: Verified against ephemeral `rex server run` instances (`--restore=false`) that launching `bin/tui.ts` via `createRexWorkspaceClient(endpoint, { starterCommand })` emits live root `app=dispatch` and hierarchical `blocked:permission` / `working` child OSC 7501 records readable via `com.superlogical.terminal.program_status`, that `toggleFloatingDashboard` creates, minimizes, and restores a floating Dashboard layer, that spawning 2+ concurrent waiting agents emitting `blocked` OSC 7501 in `radio-test` lets the Attention Queue attach a live float on `f` and resolve each agent once while clearing blocked status, and that `handoffAttentionToHuman` floats and focuses a live detached block cleanly while auditing the handoff.
