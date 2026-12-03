# Dispatch-owned Rex workspace

[DIS-124](https://linear.app/outfitter/issue/DIS-124) establishes the terminal ownership boundary for [DIS-123](https://linear.app/outfitter/issue/DIS-123). An operator can ensure one dedicated Rex session for a Dispatch station on an explicitly selected local Unix socket. The CLI defaults to the station `local` and session label `dispatch`.

```sh
bun bin/cli.ts runtime workspace ensure --server unix:///absolute/path/to/rex.sock
```

The operation records the Rex server instance, exact session ID, and starter window and block IDs in the station database. Repeating it returns the same session only after the CLI rechecks the live instance and exact session. The starter pane runs `/usr/bin/true` and remains open after exit to keep the initially empty workspace available for launches.

A name collision, a missing or renamed recorded session, or an unverified create response leaves the workspace held. The Rex create checks the expected server instance on the same control connection it uses for the mutation. If Rex confirms the instance changed before creation, Dispatch releases the unused reservation. A durable creation claim prevents another operation from retrying an ambiguous Rex mutation. Inspect the exact instance and session before any recovery. Enrollment of an external conversation supplies delivery authority independently of this workspace record.

## Managed launch

[DIS-125](https://linear.app/outfitter/issue/DIS-125) adds the CLI-only `runtime agent launch` command. It resumes an existing registered native Claude or Codex conversation in a new window of its station’s recorded workspace. Select a native conversation whose prior owner has stopped. Use the exact station, canonical conversation, native session, and current binding generation. Launch currently accepts the default provider profile. The working directory must be an existing canonical absolute path.

Supply `--confirm`, `--operator-reference`, and a stable `--idempotency-key`. Dispatch reserves the conversation and generation before asking Rex to launch. It records the window and block as soon as Rex returns them, then corroborates placement, working directory, process ID, process start time, and exact resume arguments before recording the new management binding. A fresh invocation with the same arguments can recover the receipt while that exact process remains live. An ambiguous launch holds its claim for inspection, including the window and block IDs when Rex returned them.

Dispatch verified this path with Rex preview.27 and native Codex 0.172.0 in an isolated `radio-test` session. Codex returned the disposable native ID during bootstrap. Two separate Dispatch CLI processes returned the same window, block, process, and binding generation, and the managed terminal displayed the earlier synthetic conversation reply. Provider readiness and delivery still require their own evidence.

[DIS-126](https://linear.app/outfitter/issue/DIS-126) covers reconciliation and cleanup of exited panes. [DIS-127](https://linear.app/outfitter/issue/DIS-127) covers opt-in stopping of live idle agents.
