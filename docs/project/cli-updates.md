# CLI updates

Updated: 2026-12-27. Work: [DIS-173](https://linear.app/outfitter/issue/DIS-173), after [DIS-172](https://linear.app/outfitter/issue/DIS-172).

`dispatch update [target]` runs the `system.update` trail. `src/versions/update-plan.ts` chooses a command from how the installed copy arrived, and `src/versions/updater.ts` runs it.

## Behavior

- Without `--confirm` the command only shows the plan and the current sessions that Dispatch launched with an older version. `--dry-run` wins over `--confirm`.
- Homebrew copies use the `brew` of their own prefix and the package name in their path. Global npm and Bun copies of `claude` and `codex` use that package manager, also when the npm belongs to a Node.js that mise installed. Standalone copies of `codex`, `claude`, `agy` and `amber` use their own updater.
- Every other copy is reported as `manual` with the reason, such as a source checkout, a system package, a tool that mise installed itself, a package in a project, a Dispatch that did not come from Homebrew, or a version Dispatch does not recognize.
- Updates run one at a time. An updater gets ten minutes, then a request to stop, and five seconds later it is ended. That counts as a failure. Only the updater itself is stopped: a process it started, such as the `npm install` of `codex update`, can keep running after the failure is reported.
- A new process must report the version after each update. A failure does not stop the remaining updates, and the command then ends with an error that names what failed and what was updated.
- The trail needs the admin scope and is on neither MCP allowlist. `rex` is not covered, because updating it affects every session of a server.

## Evidence

- **Verified on Linux, 2026-12-27:** the real command with a stand-in `codex`. The preview changed nothing, and `--confirm` ran `codex update` and read the new version from a new process.
- **Verified with a fake `npm`:** `codex update` of the real Codex 0.180.0, installed with npm, runs `npm install -g @openai/codex`.
- **Mocked only:** command choice for each install source, failures and version checks, in `__tests__/cli-update.test.ts`.
- **Not verified:** the Homebrew commands on a real Mac, and the real updaters of `claude`, `agy` and `amber`.

Restarting outdated sessions on the new version is not implemented yet.
