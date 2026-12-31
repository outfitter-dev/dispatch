# Dispatch-owned Rex workspace

[DIS-124](https://linear.app/outfitter/issue/DIS-124) establishes the terminal ownership boundary for [DIS-123](https://linear.app/outfitter/issue/DIS-123). An operator can ensure one dedicated Rex session for a Dispatch station on an explicitly selected local Unix socket. The CLI defaults to the station `local` and to the session label in the `workspace` settings, which is `dispatch` unless you change it.

```sh
bun bin/cli.ts runtime workspace ensure --server unix:///absolute/path/to/rex.sock
```

The operation records the Rex server instance and exact session ID in the station database. Repeating it returns the same session only after the CLI rechecks the live instance and exact session.

By default the new session has no window ([DIS-174](https://linear.app/outfitter/issue/DIS-174)). Rex keeps a session without windows, so detached workers can start and finish in it without leaving an empty tab behind. `starterBlockId` and `starterWindowId` stay null until Dispatch opens the first window, such as the Dispatch tab. Floating a worker needs an open window. Surfacing one from the dashboard while none is open gives the worker its own window and reports the action `opened`.

### Workspace settings

Set these under `workspace` in `~/.config/dispatch/config.json`. `dispatch doctor` shows the values in use, and an unknown key or value is an error.

```json
{
  "workspace": {
    "sessionLabel": "dispatch",
    "tuiTab": "auto",
    "windowless": true
  }
}
```

| Setting | Default | What it does |
| --- | --- | --- |
| `sessionLabel` | `dispatch` | The Rex session that Dispatch creates and owns. A host that already owns a live session keeps it: close that session before changing the label. |
| `windowless` | `true` | Creates the session without a window, and makes `dispatch new codex` launch detached. With `false`, the session opens with a starter window and each new worker gets its own tab. `--window` and `--detached` override it for one launch. |
| `tuiTab` | `auto` | `always` opens the [labeled Dispatch tab](rex-tui.md#the-dispatch-tab) whenever Dispatch ensures the workspace, including at `dispatch server start`, which says so when it finds no local Rex server to open it in. `auto` opens it when you run `dispatch tui` inside the Dispatch session. `never` leaves `dispatch tui` in the terminal you ran it in. |

`runtime workspace ensure` takes `--session-label`, `--windowless` and `--tui-tab` to override them for one call. `windowless` applies only when a session is created.

If the recorded session was closed and the same Rex server instance is still running, the next `workspace ensure` or `dispatch new codex` creates a replacement and records it. Launches whose blocks closed with the old session are recorded as missing. A block that was moved to another session keeps its launch.

A name collision, a renamed recorded session, a replaced Rex server instance, or an unverified create response leaves the workspace held. The Rex create checks the expected server instance on the same control connection it uses for the mutation. If Rex confirms the instance changed before creation, Dispatch releases the unused reservation. A durable creation claim prevents another operation from retrying an ambiguous Rex mutation. Inspect the exact instance and session before any recovery. Enrollment of an external conversation supplies delivery authority independently of this workspace record.

## Managed launch

[DIS-125](https://linear.app/outfitter/issue/DIS-125) adds the CLI-only `runtime agent launch` command. It resumes an existing registered native Claude or Codex conversation in a new window of its station’s recorded workspace. Select a native conversation whose prior owner has stopped. Use the exact station, canonical conversation, native session, and current binding generation. Launch currently accepts the default provider profile. The working directory must be an existing canonical absolute path.

Supply `--confirm`, `--operator-reference`, and a stable `--idempotency-key`. Dispatch reserves the conversation and generation before asking Rex to launch. It records the window and block as soon as Rex returns them, then corroborates placement, working directory, process ID, process start time, and exact resume arguments before recording the new management binding. A fresh invocation with the same arguments can recover the receipt while that exact process remains live. An ambiguous launch holds its claim for inspection, including the window and block IDs when Rex returned them.

Dispatch verified this path with Rex preview.27 and native Codex 0.172.0 in an isolated `radio-test` session. Codex returned the disposable native ID during bootstrap. Two separate Dispatch CLI processes returned the same window, block, process, and binding generation, and the managed terminal displayed the earlier synthetic conversation reply. Provider readiness and delivery still require their own evidence.

## Exited panes and reconciliation

[DIS-126](https://linear.app/outfitter/issue/DIS-126) opts each managed launch into Rex’s terminal exit policy. Rex removes the pane as its program exits and closes the window if that pane was its last block. An unrelated pane in the same window stays open. The exit policy follows the managed terminal if an operator moves it. The session itself remains when its last window closes, so it stays available for future launches.

`runtime workspace reconcile --station-id <id>` refreshes the station’s launch records and returns recent closed records. Supply `--sweeps` and `--interval-ms` to check immediately and then periodically while the command runs. Reconciliation uses stable Rex inventory and the original session, window, block, and process evidence. A moved or detached pane, a replaced instance, or a partial inventory holds the launch for inspection. A block absent from stable inventory can close the launch record with an unknown exit outcome. Conversation records, delivery history, and inbox messages are retained. Each run also retries, once, provider archive sync for archived agents on that host whose last outcome was `pending` or `failed`, and reports the new outcomes in `providerArchives` (`synced` and `unsupported` rows are left alone). An agent unarchived before its retry starts is skipped; one unarchived during the retry is restored in the provider, and counts as `failed` or `pending` if that restore does not work. An archive that another Dispatch command is still syncing counts as `pending` and is left to that command. Only the host's own Dispatch process can reach its provider history, so when the process runs on another host, or cannot tell which host it is (set `DISPATCH_HOST_ID` or `DISPATCH_HOST_NAME`), the retry is skipped, reported as `providerArchives.skipped`, and the stored outcomes wait. Unarchive stores no provider state, so only archives are retried.

Managed panes created before the exit policy can remain open after the program exits. Rex’s retained exit record has the exit code but lacks a process generation, so Dispatch holds that launch for inspection. Verify the recorded pane and exited process in Rex, close that pane as the operator, then reconcile again. Once reconciliation records complete absence, a fresh launch key can be used.

Rex preview.27 closed a disposable pane after a fast exit with code 7. In a separate mixed window, a managed Claude 2.1.335 process exited after its workspace trust prompt was declined. Rex removed the managed pane and retained the manual pane and its live process. A fresh Dispatch CLI process recorded the missing launch without asserting a verified exit code. Two later sweeps returned the same durable closure, and the stored message and its facts were byte-for-byte identical before and after. These trials used isolated `radio-test` sessions.

A second isolated trial upgraded a pre-policy database, held its retained exited pane, and reconciled complete absence after the exact pane was closed. A fresh managed launch then exited before child verification and left only a window and block receipt. Reconciliation closed the failed attempt. The old key remained fenced, and a fresh key resumed the same native Codex conversation in the previously unused binding generation.

[DIS-127](https://linear.app/outfitter/issue/DIS-127) covers opt-in stopping of live idle agents.

## Capability discovery, event streaming, and transfer-safe reconciliation

[DIS-141](https://linear.app/outfitter/issue/DIS-141) adds runtime Rex capability discovery (`help.all` + `server.status`), a persistent `rex events --all --json` NDJSON consumer with automatic reconnect on server restart, and cross-session transfer-safe reconciliation.

- **Capability discovery (`src/runtime/rex-capabilities.ts`)**: Reads the connected Rex server's `help.all` contract at runtime alongside `server.status` and CLI/Lua probes so `1.0.2-preview` capabilities (`rex send --submit`, `rex.exec.session`, live-screen `com.superlogical.terminal.format` region arguments) are gated cleanly while preserving full compatibility with `rex 1.0.1` (API revision 31).
- **Persistent event stream (`src/runtime/rex-events.ts`)**: Streams `rex events --all --json` (`block_closed`, `block_created`, `window_closed`, `window_created`, `program_status_changed`, `program_resume_changed`, `child_exited`, `process_changed`, and session/client lifecycle events) with chunk-safe NDJSON framing and bounded exponential-backoff reconnect when the Rex server restarts.
- **Transfer-safe exit corroboration (`src/runtime/rex-event-reconciler.ts`, `src/runtime/managed-reconcile.ts`)**: Because `session.transfer_window` emits `block_closed` on the source session and `block_created` on the destination while keeping the same `block_id`, `window_id`, and live process running, Dispatch never marks a launch closed from a single-session `block_closed` event alone. It corroborates cross-session `session.list_blocks` and process identity across all sessions on the server instance, preserves the active binding when the window moved sessions, and resolves live follow-up routing via `target.resolve` (with cross-session `session.list_blocks` fallback).

## Detached and floating block lifecycle

[DIS-142](https://linear.app/outfitter/issue/DIS-142) extends managed launches and exposes Trails for live pane attachment without restarting processes:

- **Headless launch placements (`runtime.agent.launch --placement`)**: Supports `window` (default), `detached` (`session.new_block`), and `float` (`session.new_layer` + `session.set_layer_state` minimized) inside the station's owned Rex workspace.
- **Attach, detach, and focus trails (`runtime.agent.attach`, `runtime.agent.detach`, `runtime.agent.focus`)**:
  - `runtime.agent.attach` supports one-action floating-layer toggle (`session.float_block` / `session.set_layer_state` `normal` ↔ `minimized`), split placement (`session.move_block` after verifying the anchor block is currently placed), and window transfer (`session.transfer_window`).
  - `runtime.agent.detach` detaches (`session.detach_block`) or minimizes a live block while preserving the running process.
  - `runtime.agent.focus` resolves a `block_id`'s current `session_id` directly through `target.resolve({ kinds = { "session" }, queries = { block_id } })` (transfer-safe across sessions), restores minimized floating layers, focuses the block on the server, and optionally runs single-shot decoupled client surfacing (`client.list` → `client.inspect` → `client.perform`) that never retries on timeout.

## Cold-start Codex workers, ownership, and tiered output visibility

[DIS-144](https://linear.app/outfitter/issue/DIS-144) adds `runtime.agent.start` and `runtime.agent.output`:

- **Cold-start Codex (`runtime.agent.start`)**: Launches a fresh Codex process in a detached (`session.new_block`) or minimized floating (`session.new_layer` + `session.set_layer_state`) Rex block with automatic `bin/mcp-actor.ts` wiring via `DISPATCH_NEXT_LAUNCH_TOKEN`, supporting both `interactive` and `oneshot` (persisting a private `0600` markdown artifact and auto-closing) modes.
- **Readiness gate**: Waits up to `readinessTimeoutMs` (default 30s) for `SessionStart` hook capture (corroborated with OSC 7577 `program_resume_records` / OSC 7501 when present). If startup stalls on a trust or auth prompt, Dispatch leaves the screen untouched and returns `firstMessageSent: false`.
- **Parent/child worker ownership (`src/runtime/worker-ownership.ts`)**: Persists orchestrator/child links with `--outlive-parent` semantics so parents receive inbox notices when children block or exit, and non-outliving children can be torn down when their parent exits.
- **Tiered output visibility (`runtime.agent.output`)**: `message.reply` remains primary (`mode: 'reply'`), with opt-in bounded last-turn `transcript_path` reads (`mode: 'transcript'`, refusing symlinks and hard-capped at 64 KiB, off by default on list/hook endpoints) and explicit `com.superlogical.terminal.format` debug inspection (`mode: 'screen'`).

## Continuous worker daemon, completion tracking, and safe teardown

When several hosts share a local database, each worker reports native observations for its own conversations and replies to its own host's messages. It advances past other hosts' records without emitting their events or triggering their lifecycle actions. Each host keeps its own position. Observe-only workers keep that position in memory.

[DIS-145](https://linear.app/outfitter/issue/DIS-145) and [DIS-146](https://linear.app/outfitter/issue/DIS-146) complete the end-to-end local Codex worker lifecycle:

- **Continuous local worker daemon (`bun bin/server.ts worker`, `src/daemon/worker-daemon.ts`)**: Continuously tails daily hook JSONL files via `importHookFile` (`@skillset/legend`), consumes `rex events --all --json` for transfer-safe cross-session reconciliation, emits normalized lifecycle events (`session.started`, `session.working`, `session.turn_stopped`, `session.blocked`, `session.replied`, `session.exited`, `message.delivered`), and auto-delivers queued `request_delivery` Codex messages while honoring a configurable human draft-wait quiet window (`src/daemon/draft-wait.ts`) on attached panes. Automatic delivery considers only a message that froze the generation of the recipient's live managed binding; a message addressed while the recipient was stopped or not yet authorized stays in its inbox. The scan pages through the queue oldest first, so held messages (unapproved sender, no queue thread id) do not delay deliverable ones behind them. A message that a tick could not finish (a draft in the pane, a pane that could not be read, a delivery that a locked database could not record) is tried again first on the next tick, wherever the scan has got to, and the same recipient's later messages wait behind it, so each recipient gets its messages oldest first. A message that is refused for good, such as one with a null byte, holds nothing back. The daemon also reconciles the managed launch inventory each time the Rex event stream starts or reconnects, so a worker that exited while the daemon or the stream was down is still noticed. Rex gives no sign that it has started sending events to a new stream, so the inventory is taken once more when the stream's first event arrives; an inventory that could not inspect every launch is taken again with backoff, up to five times. A managed worker's `session.exited` event and parent notice come from the recorded closure (`worker_reported_exits` tracks what was reported) and name the block of the launch that closed, so a launch closed by another process such as `runtime workspace reconcile` is reported once on the next tick. A parent notice that cannot be stored because of an internal failure, such as a locked database, holds its exit or blocked event back and is written again on the next tick, for up to five attempts; after that, or when the notice is refused for good (for example the parent is archived), the event is reported without it. An observe-only daemon does neither.
- **Monotonic completion tracking (`completion_seq`)**: `ObservationStore` separates unseen turn completions (`done`, `completionSeq > lastSeenCompletionSeq`) from fresh/restored/viewed sessions (`idle`). Explicit focus (`runtime.agent.focus` / `markConversationSeen`) marks completions seen while passive reads do not.
- **Hook OSC 7501/7577 emission (`src/hooks/osc-emit.ts`)**: Fail-open OSC 7501 status transitions and optional `OSC7577_TOKEN`-authenticated SHA-256 resume records for providers that do not emit them natively.
- **Graceful, armed, and forced teardown (`runtime.agent.stop`, `src/runtime/agent-stop.ts`)**: Verifies exact Rex instance, block, PID, and process generation (transfer-safe across sessions), enforces safe turn/inbox boundaries, supports Stop-hook turn-boundary arming (`--arm-at-turn-end`), refuses stale input via `UserPromptSubmit` tombstoning, supports explicit `--force` `block.close`, tears down non-outliving children, confirms cross-session absence, and preserves all conversation and inbox history. With `--archive` ([DIS-171](https://linear.app/outfitter/issue/DIS-171)) it also archives the agent once the stop is recorded, in Dispatch and in the provider (the same path as `agent archive`, forced when the stop was forced); an armed stop stores `archive_on_stop` and archives when the Stop-hook teardown runs. The receipt reports `archived`, `providerArchive`, and `archiveError`. A failed or `pending` archive never undoes the stop, and a `pending` or `failed` provider outcome stays stored for retry. The worker daemon runs an armed teardown at the next turn boundary; when that run fails before the exit is sent (for example Rex is unreachable) or the daemon was not running when the turn ended, it retries with backoff while the agent stays at a turn boundary. The send is recorded once, after the checks that can fail without sending (the agent's identity, what Rex supports) and immediately before the command is handed to Rex. Only the process that records it sends, and neither the retry nor a later turn end sends it again: an unconfirmed exit is left for the operator to stop the agent again. The one exception is an exit that Rex refused, meaning the first command (`rex send --submit`, or the text step) finished with a non-zero exit code: the record is taken back and the exit is tried again, until Rex has refused it five times. Then the arm is given up and the daemon reports it once, with a `session.blocked` event (`detail.trigger` is `armed_stop_refused`) and a parent notice. A command that timed out, or an Enter that failed after the text went in, is not a refusal.

## Multi-provider OSC 7501 activity and OSC 7577 resume corroboration

[DIS-134](https://linear.app/outfitter/issue/DIS-134) introduced `runtime.workspace.activity` and `runtime.workspace.jump` for interactive `agy` panes, and [DIS-143](https://linear.app/outfitter/issue/DIS-143) generalizes both across Codex, Claude, and Antigravity:

- **Canonical OSC 7501 projection**: `runtime.workspace.activity` reads `com.superlogical.terminal.program_status` across Codex, Claude, and Antigravity panes (recognizing both direct foreground executables and wrapped processes whose root `program_status` `app`/`effective_app` matches the foreground PID) and projects onto Rex's canonical five states (`idle`, `working`, `done`, `blocked` with `attention: permission | question | auth`, `error`), plus `exited` and `unknown`, alongside hierarchical child records.
- **Trust-aware redacted OSC 7577 corroboration**: `runtime.workspace.activity` reads `com.superlogical.terminal.program_resume_records` and emits only redacted metadata (`program`, `cwd`, `trusted`, `rule`, `untrustedReason`, `authority: 'trusted_rule' | 'unverified_evidence'`, `envVarNames` without values, and UUID-only `corroboratedNativeSessionId`). Raw `command`, `reported_command`, and `env` values are never logged or returned, and untrusted records are treated strictly as unverified evidence rather than relaunch authority.

```sh
bun bin/cli.ts runtime workspace activity --station-id "$station_id"
bun bin/cli.ts runtime workspace jump --station-id "$station_id" \
  --block-id "$block_id" --process-pid "$process_pid" \
  --process-generation "$process_generation"
```

Use the pane and process identifiers returned by activity. A jump rechecks the exact server, owned session, pane, and process generation across Codex, Claude, and Antigravity panes. It follows a window move within that session and focuses the current pane when invoked. The operation changes focus only within the scoped Rex session. A partial roster flags that it could not inspect every eligible pane in the bounded snapshot.

The [operator fixture](../../fixtures/rex-activity/README.md) and [live proof](proofs/2026-12-04-rex-antigravity-activity.md) cover a native permission dialog, window move, explicit jump, and process exit.

## Live overview TUI and floating Dashboard

[DIS-149](https://linear.app/outfitter/issue/DIS-149) adds an optional `starterCommand` to `createRexWorkspaceClient` so the starter pane can run the live Dispatch overview TUI (`bin/tui.ts`, built with Vercel Labs' `tui` SDK), alongside a one-action floating Dashboard layer toggle (`bin/tui.ts toggle-dashboard`) and hierarchical OSC 7501 / OSC 7577 integration. See [Live Dispatch overview TUI](rex-tui.md) for layout, keybindings, artifact extraction, and the opt-in Rex `init.lua` trust rule.
