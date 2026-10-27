# DIS-106 global collector qualification

Result: **PASS** for the authorized collector-only scope.

The normal installer deployed the collector from clean revision `03b6f1782a8a2b0f62c6df738ca9bd4cd3e62899`. The source checkout was clean before installation and remained clean after native proof. The installed manifest and live files agreed on all three controlled artifact hashes:

- bundle: `384a762e1d1b7675e45b5383ca1b2784d7caff27a873389242de8fc438130d3e`
- runtime configuration: `256ba1067ee9f62050fcd1b4f12831e147f8bf7a00ae4367ad842dc1a7fa3da9`
- wrapper: `389432bf6ba0fd23c63f00c1ce8be7ad03633875af85bf02b4fbb936d8017221`

The install verifier also confirmed regular-file types, expected ownership/modes, recoverable backups of the prior provider configurations and manifest, preservation of unrelated settings, and one consistent installed command across the expected 9 Claude and 7 Codex handlers.

## Installed-copy isolation smoke

The hostile-project control demonstrated that an unisolated direct bundle run executes the project preload and exposes synthetic stdin. The installed wrapper prevented both behaviors, exited successfully, wrote one collector record, and preserved the provider-supplied original event cwd. No installed files were altered for the smoke.

## Native lifecycle proof

Native versions were Claude Code 2.1.311, Codex CLI 0.164.0, and Rex Beta `0.0.1792787366-g623b2d`.

Fresh disposable Claude and Codex runs each produced the complete ordered lifecycle:

`SessionStart -> UserPromptSubmit -> PreToolUse(Bash) -> PostToolUse(Bash) -> Stop -> SessionEnd`

For each provider, the tool pair shared one tool-use identity, every record retained the exact disposable cwd, and only the synthetic `pwd` probe was run. Claude exited 0. The interactive Codex block was exited gracefully; the block disappeared and SessionEnd was present afterward.

All disposable owned blocks were removed. Final Rex inventory contained only the protected pre-existing shell block, on the same server instance as preflight. No existing conversation or default session was controlled, and no daemon, restart, authentication, acknowledgement, delivery, or task-completion action was performed.

## Qualification caveats

- The first Claude launch was rejected before the agent started because the supplied strict MCP override had an invalid shape. The one corrected retry produced the complete qualifying lifecycle.
- A pre-existing unrelated Claude SessionEnd hook could not find `node` in its PATH. The installed collector still captured SessionEnd and Claude completed successfully.
- A non-interactive Codex exec emitted SessionEnd without Stop. It is retained as partial evidence only; the subsequent interactive run produced both Stop and SessionEnd and is the qualifying Codex proof.

Last proven: the normally installed global collector safely captured complete native Claude and interactive Codex lifecycle/tool metadata on this host without hostile-project preload or stdin exposure, while preserving unrelated settings and protected Rex inventory.

First unproven: downstream Dispatch ingestion, identity binding, delivery, acknowledgement, restart persistence, deployment, and multi-host continuity were not exercised and are not claimed.
