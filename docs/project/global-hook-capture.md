# Global observational hooks

[DIS-106](https://linear.app/outfitter/issue/DIS-106) records Matt's explicit
2026-10-26 authorization to install global Claude and Codex hooks, with the
requirement that collector failures never block the native process.

## Scope

Provider hook facts, payload field mappings, and session/host environment
readers are sourced from the pinned `@skillset/legend@0.1.0` package
(`src/hooks/legend.ts` and `src/hooks/environment.ts`).

The collector reads raw hook payloads through `@skillset/legend/hooks`
`readHookPayload(source, payload, { content: false })` and retains allowlisted,
event-scoped metadata: provider, native session ID, event, cwd, transcript
path, prompt/turn/tool IDs, tool name, agent IDs/type, model, lifecycle source,
reason, permission mode, notification type, and the boolean `stop_hook_active`
flag. It adds a schema version and local capture timestamp. It does not read
transcripts or retain prompt text (`prompt`), assistant text
(`last_assistant_message`), tool arguments/results, notification messages, or
credentials; legend `text` fields stay withheld by default and out-of-scope
fields are ignored.

Provider session environment and runtime host/multiplexer detection use
`@skillset/legend/sessions` (`readSessionEnv` with default `{ personal: false }`
so personal variables such as signed-in emails stay withheld) and
`@skillset/legend/hosts` (`readHostEnv`). Environment readings are treated as
inherited hints, not proof of active runtime ownership or liveness.

Identifiers and tool names are bounded tokens (256 bytes); paths are bounded
to 4096 bytes and reject control characters. Known lifecycle, permission, and
notification values are seeded from `@skillset/legend/payloads` (supplemented
with locally observed Claude modes and notification types). Unrecognized enum
or event strings become `unknown`, which is collector normalization rather than
a value reported by the provider. Native hooks and local filesystem paths remain
trusted metadata sources; these checks reduce accidental body capture and do not
classify arbitrary strings as non-sensitive.

These are provisional observations for DIS-100. A native session ID is not a
logical Dispatch identity, a Stop event is not task completion, and a callback
is not a message acknowledgment. This feed does not establish Rex ownership.
Capture is best effort: malformed/oversized inputs, timeouts, storage failures,
and abrupt shutdown can leave gaps. Missing events never prove inactivity.

Registered events are derived by intersecting Dispatch Next's observational
event subset with each provider's native inventory in `@skillset/legend/hooks`
(`0.1.0`):

- Both providers: `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
  `PostToolUse`, `Stop`.
- Claude additionally: `SessionEnd`, `PostToolUseFailure`, `StopFailure`,
  `Notification` (9 events total).
- Codex: 5 registered events under `@skillset/legend@0.1.0` (the pinned
  `hooks.json` Codex inventory lists 10 native events and does not yet include
  `SessionEnd` or `Interrupt`; `@skillset/legend/payloads` models both from
  Codex's generated hook schemas, so ingress and observation validation continue
  accepting Codex `SessionEnd` and `Interrupt` records).

## Failure behavior

A separate command handler is appended to each event; existing handlers retain
order and configuration. Commands use absolute paths and an outer shell guard
so even a missing wrapper returns success. Handlers run asynchronously except
SessionEnd. The wrapper suppresses stdout/stderr, requires a timeout utility,
and bounds the collector to one second with a 0.2-second forced-kill grace.
Missing runtime/helper/timeout utility, invalid input, and storage errors drop
the event. The collector emits no control or context response. Because that is
silent, `dispatch doctor` reads the installed command and fails its `hooks`
check when the wrapper, runtime, collector bundle, runtime config or timeout
utility is missing or not usable.

Claude's ordinary async hooks do not enforce the native timeout, so the wrapper
is essential. Codex always executes SessionEnd synchronously; it can therefore
wait for this small bounded capture. Existing unrelated hooks keep their own
behavior. This collector does not change their failure handling. Native
semantics were checked against the [Claude hook reference](https://code.claude.com/docs/en/hooks)
and [Codex hook reference](https://developers.openai.com/codex/hooks).

## Client plugin

`plugins/dispatch` packages the same handlers and the Dispatch skill for Claude Code (`.claude-plugin`) and Codex (`.codex-plugin`). Each manifest names its own hooks file, because both clients would load a shared `hooks/hooks.json`. Codex runs plugin hooks only after the user reviews them.

`hooks/capture.sh` finds the `dispatch` on `PATH` and runs the collector and wrapper beside it, so the collector always matches the installed version and the plugin ships no copy. The same failure rules apply: anything missing drops the event and returns success. When Claude Code's own settings (`CLAUDE_CONFIG_DIR` included) already run the installed wrapper and its files are present, the script exits, so an event is recorded once. Codex skips hooks that its user has not reviewed, and the script cannot see which ones run, so there it always captures. Approve either the plugin's hooks or the ones from `dispatch setup codex` in `/hooks`; with both approved, each event is recorded twice. `dispatch doctor` does not check plugin hooks.

The packaged skill only tells the agent to run `dispatch skill`. Tests hold its name and description, the plugin version, and the registered events equal to what the command and `dispatch setup codex` produce.

## Local installation

Run the checked-in installer from a clean checkout after installing the
committed dependencies. Bun 1.4.2 and GNU coreutils `gtimeout` (macOS) or
`timeout` (Linux) must be executable on PATH during installation:

```sh
bun install --frozen-lockfile
bun bin/install-hooks.ts
```

The command bundles the collector, copies the wrapper and an empty controlled
`hook-capture.bunfig.toml`, resolves and pins the current Bun/timeout paths, validates both
settings files, and adds or updates only its owned handlers. The wrapper runs
Bun from that private installation directory with the installed config passed
explicitly, so project-local Bun preloads cannot execute in the collector. The
provider-reported `cwd` remains metadata in the captured event; it is not the
collector process directory. An owned handler is replaced as a complete managed
definition so the fail-open execution contract is enforced; custom fields
inside that definition are not preserved. Run the same command to update an
existing host; it
does not add duplicate registrations. Existing unrelated settings and hook
order are preserved. A clean checkout gives an exact source revision; a dirty
checkout is recorded as `<HEAD>+dirty`, and the manifest also records hashes of
the installed bundle and wrapper.

Backups are scoped to this installation under `backups/<UTC timestamp>/` and
include the pre-write provider settings. The private manifest records artifact
and configuration hashes, installed source revision, and backup paths. Before
changing installed artifacts, any prior active manifest is archived as
`backups/<UTC timestamp>/install-manifest.previous.json` and the active receipt
is invalidated. Only a fully verified success recreates the active manifest;
an absent active manifest after failure means current installation state needs
verification, while the prior receipt remains recoverable. Each
configuration replacement is atomic and checks for concurrent edits immediately
before writing, then verifies both committed files again before recording the
manifest. The manifest is an installation receipt; later user edits can change
the live settings. The two-provider operation is not one filesystem transaction:
if a later step fails, the error identifies completed providers. Inspect that
receipt and fix the reported condition, then rerun; do not restore entire old
settings files over later user edits.

Provider configuration paths must be absent or regular files. The installer
rejects existing and dangling symbolic links during preflight, before creating
backups or deploying artifacts, and repeats that validation before each owned
write and before recording the manifest. It never follows or replaces a linked
settings path; resolve that path explicitly before rerunning installation.

Codex trust is tied to the individual handler definition. Updating only the
bundle behind unchanged paths leaves the definition stable. Changing a pinned
wrapper/runtime/timeout path or handler options requires reviewing that exact
new definition through `/hooks` again. The installer never grants trust.

On the verified Studio host, the installed copy is independent of the working
checkout:

- Runtime: `/Users/operator/.bun/bin/bun`, invoked with `--no-env-file`.
- Timeout: `/opt/homebrew/bin/gtimeout`, pinned as an explicit wrapper argument.
- Wrapper: `~/.local/share/dispatch-next/hooks/hook-capture-wrapper.sh`.
- Bundled collector: `~/.local/share/dispatch-next/hooks/hook-capture.js`.
- Bun config: `~/.local/share/dispatch-next/hooks/hook-capture.bunfig.toml`, explicitly
  selected while the collector runs from that directory.
- Capture: `~/.local/state/dispatch-next/hooks/YYYY-MM-DD.jsonl` (UTC day).
- Registrations: `~/.claude/settings.json` and `~/.codex/hooks.json`.

Capture directories use mode 0700 and files mode 0600. Direct symlinked state
directories and log files are rejected; file permissions are applied through
the opened regular-file descriptor. Each append uses one write with both a
leading and trailing newline, and checks the UTF-8 byte count. Readers must ignore blank framing lines and report malformed fragments as observation gaps. That
production reader is implemented separately under DIS-100; DIS-106 establishes
the framing and failure boundary only. A partial record therefore cannot consume the next complete event. No concurrent
writer truncates or repairs another writer's data. There is no network,
daemon, automatic retention policy, or log-to-database import in this slice.
The default state root respects XDG_STATE_HOME; DISPATCH_HOOK_STATE_DIR supports
isolated storage verification. The timeout executable is pinned in each
registration, not resolved from an ambient environment variable or PATH.

Codex trusts exact hook definitions. Preserving unrelated groups and their
indices keeps their Codex trust keys stable. Dispatch-owned handlers are
replaced as complete fail-open definitions; changed observer definitions
require individual review again. Use `/hooks`,
open the intended event and handler, verify its source and full command, then
trust that handler. Do not infer activation in every already-running client
from settings being present on disk.

## Disable and rollback

To stop capture immediately, rename only the installed collector bundle. The
remaining wrapper then drops events and returns success. To remove the
registration, remove only handlers whose command references this installed
wrapper, retaining all other handlers and settings. Do not replace a whole
settings file with an old backup if other settings have changed since install.
Private pre-install backups and the install manifest are kept under the local
hook installation directory; they are not committed to this repository.

The [initial native proof](proofs/2026-10-26-global-hook-capture.md) and
[reviewed-commit refresh](proofs/2026-10-26-collector-refresh.md) record actual
activation, provider versions, emitted events, and limits separately from these
implementation details.
