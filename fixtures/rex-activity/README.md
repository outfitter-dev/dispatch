# Interactive Antigravity activity acceptance

Use this opt-in operator runbook to qualify DIS-134 against a real `agy` TUI. The fixture consists of synthetic work in a disposable Rex session named `radio-test`. Run the commands from the Dispatch Next checkout under test and save receipts in a private evidence directory.

Record the source commit, `agy --version`, `rex version`, and the exact server instance, session, block, process PID, and process generation. Every Rex operation uses the explicit endpoint and `radio-test` session ID. Verify the exact block and current process before entering input, approving a dialog, moving a pane, or closing a resource.

## Prepare the test session

Create a private working directory containing `proof.txt` with a synthetic marker. Use a separate private Dispatch database through `DISPATCH_NEXT_DB`. Obtain its station ID with `bun bin/cli.ts station ensure`, then create the test workspace through the product.

```sh
bun bin/cli.ts runtime workspace ensure \
  --server "$rex_endpoint" \
  --session-label radio-test
```

Inspect the returned exact session with the installed Rex CLI and verify its label is `radio-test`. If that label already belongs to unfamiliar work, stop and coordinate its ownership before proceeding. Retain the workspace receipt and its starter block as the destination for the later move.

Open one `agy` TUI manually in that exact session with `--focus=false` and `--keep-open`. Use the disposable working directory and session-local `--settings` with `{"toolPermission":"strict","agentMode":""}` so the synthetic read exercises a real approval dialog. Retain the block/window creation receipt. Antigravity's ordinary interactive command uses `agy`; `agy acp` exercises a different runtime path.

Capture the process with `rex block call -s "$rex_session_id" -b "$agy_block_id" process` on the explicitly selected server. Confirm the expected executable and cwd, and record the child PID. Trust only the disposable workspace if the TUI asks.

## Observe the native transitions

The activity command reads a fresh snapshot without changing focus.

```sh
bun bin/cli.ts runtime workspace activity --station-id "$station_id" \
  > "$evidence_dir/activity-initial.json"
```

Match the returned `agents` row to the exact `blockId`. Retain its `windowId`, `processPid`, and `processGeneration`. A live matched Antigravity pane at its input prompt should report `ready`.

In the verified TUI, submit this synthetic prompt.

> Use run_command exactly once to run /bin/cat ./proof.txt in this workspace. Wait for my approval. Read only that file, use no other tools, and reply with its contents.

Take activity snapshots while the turn starts and when its approval dialog appears. Expect `working`, then `waiting_for_input`. Read the exact pane's screen to corroborate that the pending action is the read of `proof.txt`. Rex's native status should report `blocked` with kind `permission`.

For an optional event receipt, run a bounded `rex events -s "$rex_session_id" --json` subscription against the explicitly selected server. A Lua observer may subscribe to `terminal.program_status_changed`, `terminal.program_status_removed`, `terminal.child_exited`, and `session_view_changed` within that same session. Retain current session and block IDs from each event and refresh the view after a structural change.

## Move and jump to the same conversation

While the approval is open, verify both the agy block and the disposable starter block. Move the agy block next to that starter within `radio-test` using the installed Rex move command. Retain before/after block inspection receipts. Require the same block ID, a changed window ID, and the same child PID.

Take a new activity snapshot and select the row for the original `blockId`. Explicitly invoke the operator jump using that fresh row.

```sh
bun bin/cli.ts runtime workspace jump \
  --station-id "$station_id" \
  --block-id "$agy_block_id" \
  --process-pid "$process_pid" \
  --process-generation "$process_generation"
```

Read the session view after the jump. Its active window and focused block must match the moved pane's current placement. Require the approval dialog and native conversation ID to be the same as before the move. A metadata-only Antigravity hook or session-local status-line command can supply the native conversation ID alongside inherited `REX_BLOCK` and a disposable launch correlation ID.

After rechecking the exact process and visible action, approve the single read. Take another activity snapshot when the marker appears and the TUI returns to its prompt. Require `ready` for that same live pane. Rex may report `done` at the prompt. That report describes the turn boundary, while the process receipt establishes that the agent still runs.

Invoke jump once with a deliberately different `processGeneration`. Require a refusal and verify that focus did not change. Use a second disposable station with no ownership record for this test session and require its jump request for the same block to be rejected.

## Exit and close the proof

Exit the verified agy TUI using its normal exit command or keys. A retained test pane should report `exited` after the child exit receipt is available, even if Rex still holds an Antigravity `idle` or `done` status record. An absent pane may instead disappear from the roster.

Save the final activity, process, and status receipts. Stop the exact event observers created for this run. Remove only the recorded disposable resources after verifying their ownership and exit. Record the operator's client selection before and after the run so the explicit jump has an auditable scope.

Record actual versions, observed state transitions, native conversation identity, move/jump evidence, refusal results, cleanup, and any gaps in the owning issue and versioned acceptance note.

## Environment and source references

`REX_BLOCK` identifies the pane across a window move. Window placement comes from fresh Rex inventory. A disposable Dispatch correlation variable can join hooks and the launch receipt, and grants no control authority. Keep correlation variables free of secrets because Rex stores `--env` values with the terminal.

`AGY_CLI_OSC7501_MESSAGES=brief` reduces native status messages to generic labels. Antigravity's metadata-only hooks or status-line command can add the conversation ID. These inputs complement Rex's process and placement evidence.

- [Rex Lua events](https://www.superlogical.com/rex/docs/automate/lua-events)
- [Rex Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status)
- [Antigravity hooks](https://antigravity.google/docs/hooks)
- [Antigravity status-line payload](https://antigravity.google/docs/cli/statusline/)
