# Remaining Claude and Codex usage

December 31, 2026. DIS-207 adds one read-only `system.usage` contract. Run `dispatch usage --json` or `dispatch system usage --provider claude --json`. On authenticated operator MCP, call `dispatch_next_system_usage` with `{}` or `{"provider":"codex"}`. The report needs no history indexing, provider process, sign-in, statusline installation or network refresh.

## Reading the report

Look at each window's `status`, `observedAt` and `resetsAt` before using `remainingPercent`. Times are UTC. A fresh observation can still differ from the current provider balance. A reset that has passed or an observation over 15 minutes old is stale. The time threshold follows [Codex's status view](https://github.com/openai/codex/blob/main/codex-rs/tui/src/status/rate_limits.rs). The same threshold applies to both providers.

Stale and unavailable windows return a null current estimate. A known past value can appear in `lastObservedRemainingPercent`. Missing evidence, malformed data and conflicting Claude account information never imply a full or empty allowance. A missing reset stays null. `partial` warns that a window or reset is unavailable, a file was unreadable or the configured bounds limited discovery. A valid zero can mean an exhausted window.

## What gets read

The CLI uses the caller's selected client directories. Operator MCP uses the server process's roots. Tool input cannot supply arbitrary paths. The report reads one selected home per provider per invocation. A nondefault directory receives a stable local label derived from its path. Labels distinguish directories and do not verify the signed-in account. For another profile, run the CLI in that profile's existing environment.

- **Claude.** Read the [observed Claude Code cache format](https://github.com/thevibeworks/claude-code-statusline/blob/main/docs/api/oauth-usage.md) in `$CLAUDE_CONFIG_DIR/.claude.json` or `$HOME/.claude.json` when unset. The format is undocumented and can change. The reader accepts a file up to 4 MiB, checks the cached account against the current account metadata in memory and uses `cachedUsageUtilization.fetchedAtMs`. It handles the five-hour and seven-day windows and up to 16 generic limit entries. Only quota fields and known model family labels are projected. It never reads a credential file, runs a hook or changes settings.
- **Legacy Claude capture.** If the native entry is absent, an existing Python Dispatch snapshot under `$DISPATCH_HOME/providers/claude/statusline.json` or `~/.dispatch/providers/claude/statusline.json` may supply historical evidence. The reader accepts at most 64 KiB. The previous writer could merge windows from different times and profiles. Keep each observation timestamp and report these under `unattributed` with no current estimate. Matching session filenames cannot identify their profile. See [DIS-69](https://linear.app/outfitter/issue/DIS-69).
- **Codex.** Read the tails of up to eight recently modified plain local session files under `CODEX_HOME` or `~/.codex`. The [history reader](history.md) bounds discovery to 2,048 directory entries. Each file contributes at most 128 KiB plus one alignment byte. Read [rate-limit windows](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs#L2577-L2655) from `event_msg` records with `payload.type` equal to `token_count`. Cap the result at 16 observed pools. Unknown identifiers become opaque local labels. Context and cumulative token totals cannot establish quota. A reported percentage above 100 means no remaining allowance.

Codex can [replay cached quotas when token counts change](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/mod.rs#L6660-L6667) and [carry individual spend across updates](https://github.com/openai/codex/blob/main/codex-rs/core/src/state/session.rs#L463-L482). For each rollout, `observedAt` records when the current value first appears in the visible run of identical readings. Each window ages separately. Compare those observations across files to choose the latest for each pool. If the bounded tail hides the start, the first visible reading stays unavailable with `unknown_age` until it changes or becomes stale. A new event with the same values cannot refresh it. Local timestamps cannot prove the provider's measurement time.

An [unlimited individual spend window](https://github.com/openai/codex/blob/main/codex-rs/tui/src/status/rate_limits.rs#L194-L227) reports `status: "unlimited"` while current. Both percentages are null because the native compatibility value has no financial meaning.

The report discards unrelated JSON, credentials, paths, emails, IDs and conversation text. It cannot prove a live account balance or detect every account change in a reused Codex home. A profile without local evidence remains unavailable.

## Verification

Use `bun test __tests__/usage.test.ts __tests__/claude-usage.test.ts` for synthetic profiles, reset handling, account isolation, malformed data and bounds. Use `bun test __tests__/operator-mcp-http.test.ts -t 'reports usage'` to compare the CLI and a separate `bin/server.ts mcp-http` process over authenticated loopback and verify that provider files are unchanged. The standalone server and worker share this startup path. No live profile is needed.
