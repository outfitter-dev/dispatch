# Global observational hooks

[DIS-106](https://linear.app/outfitter/issue/DIS-106) records Matt's explicit
2026-10-26 authorization to install global Claude and Codex hooks, with the
requirement that collector failures never block the native process.

## Scope

The collector retains allowlisted metadata: provider, native session ID, event,
cwd, transcript path, prompt/turn/tool IDs, tool name, agent IDs/type, lifecycle
source, reason, permission mode, notification type, and the boolean
stop_hook_active flag. It adds a schema version and
local capture timestamp. It does not read transcripts or retain prompt text,
tool arguments/results, assistant text, notification messages, or credentials.

These are provisional observations for DIS-100. A native session ID is not a
logical Dispatch identity, a Stop event is not task completion, and a callback
is not a message acknowledgment. This feed does not establish Rex ownership.
Capture is best effort: malformed/oversized inputs, timeouts, storage failures,
and abrupt shutdown can leave gaps. Missing events never prove inactivity.

Registered events:

- Both providers: SessionStart, SessionEnd, UserPromptSubmit, PreToolUse,
  PostToolUse, Stop.
- Claude additionally: PostToolUseFailure, StopFailure, Notification.
- Codex additionally: Interrupt.

## Failure behavior

A separate command handler is appended to each event; existing handlers retain
order and configuration. Commands use absolute paths and an outer shell guard
so even a missing wrapper returns success. Handlers run asynchronously except
SessionEnd. The wrapper suppresses stdout/stderr, requires a timeout utility,
and bounds the collector to one second with a 0.2-second forced-kill grace.
Missing runtime/helper/timeout utility, invalid input, and storage errors drop
the event. The collector emits no control or context response.

Claude's ordinary async hooks do not enforce the native timeout, so the wrapper
is essential. Codex always executes SessionEnd synchronously; it can therefore
wait for this small bounded capture. Existing unrelated hooks keep their own
behavior. This collector does not change their failure handling. Native
semantics were checked against the [Claude hook reference](https://code.claude.com/docs/en/hooks)
and [Codex hook reference](https://developers.openai.com/codex/hooks).

## Local installation

The installed copy is independent of the working checkout:

- Runtime: `/Users/mg/.bun/bin/bun`, invoked with `--no-env-file`.
- Timeout: `/opt/homebrew/bin/gtimeout`, pinned as an explicit wrapper argument.
- Wrapper: `~/.local/share/dispatch-next/hooks/hook-capture-wrapper.sh`.
- Bundled collector: `~/.local/share/dispatch-next/hooks/hook-capture.js`.
- Capture: `~/.local/state/dispatch-next/hooks/YYYY-MM-DD.jsonl` (UTC day).
- Registrations: `~/.claude/settings.json` and `~/.codex/hooks.json`.

Capture directories use mode 0700 and files mode 0600. There is no network,
daemon, automatic retention policy, or log-to-database import in this slice.
The default state root respects XDG_STATE_HOME; DISPATCH_HOOK_STATE_DIR supports
isolated storage verification. The timeout executable is pinned in each
registration, not resolved from an ambient environment variable or PATH.

Codex trusts exact hook definitions. Appending preserves existing handler keys;
changed observer definitions require individual review again. Use `/hooks`,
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

The [native proof](proofs/2026-10-26-global-hook-capture.md) records actual
activation, provider versions, emitted events, and limits separately from these
implementation details.
