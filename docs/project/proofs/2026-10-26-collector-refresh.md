# DIS-106 post-install collector refresh proof

Date: 2026-10-26

Result: **collector smoke passed for Claude and Codex**. Both native sessions
produced bounded semantic lifecycle records, and each `pwd` invocation produced
a correlated `PreToolUse` / `PostToolUse` pair. Provider-specific caveats are
recorded below.

## Installed-source verification

The checked installer source was clean and at the manifest revision:

```text
repository: /Users/operator/Developer/outfitter/dispatch-next
HEAD: c41ac9f32f4130ad46cc1911d3145e436eaff4a3
status --porcelain: empty
subject: fix: harden hook capture and make installation reproducible
```

The private installed manifest reports:

```text
installedAt: 2026-10-26T22:02:06.862Z
sourceRevision: c41ac9f32f4130ad46cc1911d3145e436eaff4a3
bundleSha256: 384a762e1d1b7675e45b5383ca1b2784d7caff27a873389242de8fc438130d3e
wrapperSha256: 15a2ef9f5ad23c51cd520addccaf5123793f136860641ef7ff9a34a55a9e8627
claude config afterSha256: fee9eeb23cc5351d6ac263722140f31c25e858bb4bdf90f54bf51d0458d07686
codex config afterSha256: bff38a558ddfcc248c8c7bdf2858857798c02263062736abe3002601821bc40d
```

Live SHA-256 reads matched all four manifest hashes before and after the smoke.
The installed wrapper hash also matched the `bin/hook-capture-wrapper.sh` blob
at `c41ac9f`. The bundle, wrapper, manifest, both provider configuration files,
and the capture file were regular files rather than symlinks. Modes were
private: bundle/manifest/config/capture `0600`, wrapper `0700`.

The unique installed collector command for each provider exactly matched its
manifest command. `addedEvents` remained empty for both providers, confirming
the installer preserved the existing event definitions instead of adding a
second hook surface.

## Claude native smoke

```text
Claude Code: 2.1.311
session_id: efb7f366-f4a4-4b60-920f-f4aa56a9b312
prompt_id: c5420e66-4dfd-4163-94f8-0c418d6cd4e4
tool: Bash(pwd)
tool_use_id: toolu_01R2kqBA2AQPm3rY25TeaGDe
cwd: /Users/operator/grid/artifacts/dispatch-next/full-implementation/native-delivery
```

Observed collector sequence:

```text
22:03:06.135Z SessionStart
22:03:06.320Z UserPromptSubmit
22:03:09.880Z PreToolUse      Bash  toolu_01R2kqBA2AQPm3rY25TeaGDe
22:03:11.344Z PostToolUse     Bash  toolu_01R2kqBA2AQPm3rY25TeaGDe
22:03:13.419Z StopFailure
22:03:32.357Z SessionEnd      reason=prompt_input_exit
```

The tool pair shared the same session ID, prompt ID, transcript path, tool name,
and tool-use ID. The TUI showed `pwd` returning the expected artifact directory.

After the successful tool call, Claude returned an unrelated provider API error
about tool-definition size and therefore did not render the requested final ACK.
The refreshed collector correctly represented that native outcome as
`StopFailure`, then recorded `SessionEnd` when the synthetic owner exited.

## Codex native smoke

```text
Codex CLI: 0.164.0
session_id: 01a17a3d-d337-7e91-931c-d32c5f79f171
turn_id: 01a17a3d-d5c9-7672-8966-8ce542fa2dfb
tool: Bash(pwd)
tool_use_id: exec-ff2765b3-f87c-4d20-8c6b-97fd09dfe796
cwd: /Users/operator/grid/artifacts/dispatch-next/full-implementation/native-delivery
```

Observed collector sequence:

```text
22:03:57.311Z SessionStart
22:03:57.492Z UserPromptSubmit turn=01a17a3d-d5c9-7672-8966-8ce542fa2dfb
22:04:00.090Z PreToolUse      Bash exec-ff2765b3-f87c-4d20-8c6b-97fd09dfe796
22:04:00.222Z PostToolUse     Bash exec-ff2765b3-f87c-4d20-8c6b-97fd09dfe796
22:04:02.949Z Stop
```

The prompt, tool pair, and stop shared the same session ID, turn ID, transcript
path, and permission metadata. The tool pair shared the exact tool-use ID. The
TUI showed the expected `pwd` result and final ACK:

```text
COLLECTOR-CODEX-PWD-ACK-A947
```

Codex's hook review UI showed `Dispatch Next metadata capture` as **Trusted**.
A separate `Checking UI changes · new` hook remained untrusted; no `trust all`
action or trust mutation was performed. Codex also displayed one unspecified
hook failure with exit code 127, but the Dispatch collector emitted the full
start/prompt/tool/stop chain.

Closing the interactive TUI with `/exit` did not emit `SessionEnd` for this
persisted shared-app-server thread during the observation window. Do not infer
owner-session termination from TUI detachment alone.

## Framing and payload bounds

Every record selected by either synthetic session ID had an empty line both
before and after its JSON object, matching the refreshed `\n{JSON}\n` framing.
All 11 selected records parsed independently as JSON.

The union of top-level fields was bounded to semantic metadata:

```text
Claude: captured_at, cwd, hook_event_name, native_source, permission_mode,
        prompt_id, reason, schema_version, session_id, source, tool_name,
        tool_use_id, transcript_path

Codex:  captured_at, cwd, hook_event_name, native_source, permission_mode,
        schema_version, session_id, source, stop_hook_active, tool_name,
        tool_use_id, transcript_path, turn_id
```

No prompt text, tool input, tool output, command body, response body, message
body, or transcript contents appeared in the selected collector records.

## Cleanup and boundary

- Both disposable owner processes exited.
- Rex `radio-test` returned to its original `probes` window and shell block only.
- The Claude and Codex configuration hashes still matched the install manifest.
- No repository source, Git state, provider configuration, authentication, or
  trust state was changed.

Last proven: the `c41ac9f` installed collector produces correlated, bounded,
blank-line-framed native lifecycle metadata for both providers, including a
successful pre/post tool pair.

First unproven: an interactive Codex TUI detach is not evidence of provider
session end; the persisted app-server thread emitted no `SessionEnd` in this
bounded observation.
