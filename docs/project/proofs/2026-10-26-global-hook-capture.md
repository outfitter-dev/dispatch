# Global hook capture: native lifecycle proof

Date: 2026-10-26  
Issue: DIS-106  
Environment: local Studio host, Rex `radio-test`

This proof complements the installation and rollback record in
[Global hook capture](../global-hook-capture.md). It verifies that the installed
user-global Claude and Codex hooks receive real provider lifecycle events. The
hook executable was not invoked directly for this proof.

Versions under test were Claude Code 2.1.310, Codex CLI 0.164.0, and Rex
`0.0.1792787366-g623b2d` (API revision 7). The installed collector came from
source commit `b1f6bc605`.

## Result

Both providers emitted the minimum lifecycle chain into the real global capture
file:

```text
~/.local/state/dispatch-next/hooks/2026-10-26.jsonl
```

| Provider | Native session | Native turn/prompt | Captured events |
| --- | --- | --- | --- |
| Claude Code 2.1.310 | `f2688ddd-1c9f-4274-8e3a-5464e923a26f` | prompt `33beb007-717a-4690-9b95-8cd68e48a208` | `SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd` |
| Codex 0.164.0 | `01a17a20-c713-7270-ae03-2ff714df301a` | turn `01a17a20-c756-76c3-85ed-b2fcb01e5813` | `SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd` |

The Claude capture timestamps were `21:29:36.689Z`, `21:29:36.816Z`,
`21:29:38.027Z`, and `21:30:33.883Z`. The Codex timestamps were
`21:32:12.329Z`, `21:32:12.463Z`, `21:32:14.578Z`, and `21:32:21.025Z`.
Claude reported `SessionEnd.reason=prompt_input_exit`; Codex reported
`SessionEnd.reason=other` after the native `/exit` command.

Each agent also returned its requested synthetic ACK in its native TUI and
transcript before `Stop` was captured. The probe observed no collector error in
either TUI. The JSONL file was mode `0600`; after the probe it contained nine
records and was 3,627 bytes. Eight records are the two complete chains above.
The ninth is a real Codex `SessionEnd` from the disposable trust-review session.

## Isolation and launch

Every Rex action used the explicit local server endpoint, session
`radio-test`, and exact created block ID. No existing user block was targeted.
The test retained the existing `radio-test` shell and session.

Claude ran from the already trusted DIS-98 artifact directory with only the
user settings layer, no MCP configuration, no Chrome integration, no slash
commands, and no tools:

```text
--setting-sources user --strict-mcp-config --no-chrome
--disable-slash-commands --tools '' --permission-mode manual
--session-id f2688ddd-1c9f-4274-8e3a-5464e923a26f
```

This preserved the installed user-global hooks while avoiding project/local
settings and agent tool activity. An earlier launch in a fresh temporary
directory stopped at Claude's workspace-trust prompt. The probe chose the
default **No, exit** and made no trust change; no capture record was emitted for
that attempt.

Codex ran from an empty temporary directory with a read-only sandbox,
on-request approvals, disabled web search, disabled plugin/app features,
`project_root_markers=[]`, and every configured MCP server disabled by a
one-off invocation override. Global hooks remained enabled. The prompt
explicitly prohibited tool calls, so no tool or permission event was required.

## Codex trust evidence

The first Codex launch reported exactly seven new or changed hooks. The probe
did **not** use `Trust all and continue` or the event-list `t` shortcut. It opened
`Review hooks`, visited each event, selected the single pending handler, and
verified all of the following before pressing `t` for that handler only:

- event: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`,
  `PostToolUse`, `Stop`, or `Interrupt`;
- source: `User config - ~/.codex/hooks.json`;
- label: `Dispatch Next metadata capture`;
- command: the wrapper and collector under
  `~/.local/share/dispatch-next/hooks/`, with provider `codex`;
- mode: asynchronous except synchronous `SessionEnd`;
- timeout: two seconds.

The two pre-existing `SessionStart` handlers remained enabled and trusted. A
fresh Codex launch after the seven narrow grants showed no hook-review prompt
and produced the complete four-event chain under one native session UUID.

## Captured data boundary

The eight proof records contain only the collector allowlist fields needed for
metadata correlation: schema version, provider, native hook event name,
session/turn or prompt identifier, cwd, permission/stop state where supplied,
native source/reason where supplied, transcript path, and capture time. They do
not contain the synthetic prompt body or assistant response body.

## Cleanup and limits

The Claude and both Codex disposable blocks exited through their native prompt
controls and were removed automatically by Rex. Post-cleanup session inspection
showed only the original `radio-test` shell block
`block:01a17a09-1198-7d79-8166-fce7d05939c2`. The empty temporary directory was
removed with `rmdir`; no global process kill was used.

This proves live `SessionStart`, `UserPromptSubmit`, `Stop`, and `SessionEnd`
capture for one normal no-tool turn per provider. It does not exercise
`PreToolUse`, `PostToolUse`, failure, `Notification`, or `Interrupt`; it also
does not prove collector replay, rotation, multi-host delivery, or derived
session-state projection.
