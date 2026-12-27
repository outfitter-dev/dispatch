# CLI updates

Updated: 2026-12-27. Work: [DIS-173](https://linear.app/outfitter/issue/DIS-173), after [DIS-172](https://linear.app/outfitter/issue/DIS-172).

`dispatch update [target]` runs the `system.update` trail. `src/versions/update-plan.ts` chooses a command from how the installed copy arrived, and `src/versions/updater.ts` runs it.

## Behavior

- Without `--confirm` the command only shows the plan and the current sessions that Dispatch launched with an older version. `--dry-run` wins over `--confirm`.
- Homebrew copies use the `brew` of their own prefix and the package name in their path. npm and Bun copies use that package manager. Other copies use the CLI's own updater. A source checkout, a system package, a copy that mise or a project owns, and an unrecognized version are reported as `manual`.
- Updates run one at a time. An updater gets ten minutes, then a request to stop, and five seconds later it is ended. That counts as a failure.
- A new process must report the version after each update. A failure does not stop the remaining updates, and the command then ends with an error that names what failed and what was updated.
- The trail needs the admin scope and is on neither MCP allowlist. `rex` is not covered, because updating it affects every session of a server.

## Evidence

- **Verified on Linux, 2026-12-27:** the real command with a stand-in `codex`. The preview changed nothing, and `--confirm` ran `codex update` and read the new version from a new process.
- **Verified with a fake `npm`:** the real `codex update` of an npm copy runs `npm install -g @openai/codex`.
- **Mocked only:** command choice for each install source, failures and version checks, in `__tests__/cli-update.test.ts`.
- **Not verified:** the Homebrew commands on a real Mac, and the real updaters of `claude`, `agy` and `amber`.

Restarting outdated sessions on the new version is not implemented yet.
