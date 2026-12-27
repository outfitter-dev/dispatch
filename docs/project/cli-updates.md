# CLI updates

Updated: 2026-12-27. Work: [DIS-173](https://linear.app/outfitter/issue/DIS-173), after [DIS-172](https://linear.app/outfitter/issue/DIS-172).

`dispatch update [target]` runs the `system.update` trail. `src/versions/update-plan.ts` chooses a command from how the installed copy arrived, and `src/versions/updater.ts` runs it.

## Behavior

- Without `--confirm` the command only shows the plan and the current sessions that Dispatch launched with an older version. `--dry-run` wins over `--confirm`.
- Homebrew copies use the `brew` of their own prefix and the package name in their path. Global npm and Bun copies of `claude` and `codex` use that package manager, also when the npm belongs to a Node.js that mise installed. Standalone copies of `codex`, `claude`, `agy` and `amber` use their own updater.
- Every other installed copy that is not up to date is reported as `manual` with the reason, such as a source checkout, a system package, a tool that mise installed itself, a package in a project, a Dispatch that did not come from Homebrew, or a version Dispatch does not recognize.
- Updates run one at a time. An updater gets ten minutes, then a request to stop, and five seconds later it is ended. That counts as a failure. Only the updater itself is stopped: a process it started, such as the `npm install` of `codex update`, can keep running after the failure is reported.
- A new process must report the version after each update. A failure does not stop the remaining updates, and the command then ends with an error that names what failed and what was updated.
- The trail needs the admin scope and is on neither MCP allowlist. `rex` is not covered, because updating it affects every session of a server.

## Restarting agents

`--restart-outdated` restarts the agents that Dispatch launched with an older version of the CLIs named by the target. With `--confirm` it stops each one and resumes the same native session on the installed version. Without it, the result lists what would be tried. `src/runtime/agent-restart.ts` holds the steps, and `src/runtime/rex-agent-restart.ts` reaches Rex.

- **Turn boundaries.** An agent is stopped only between turns. Rex and the recorded hooks can each hold it back. When the last hook is older than five minutes, Rex has to report the agent as idle or done. Dispatch looks again right before it stops each agent. An agent that stays busy for `--restart-wait-seconds` (600 by default) is reported as `deferred` and keeps running, which is not an error.
- **What stays.** The canonical ID, the inbox with its unresolved items and the requests that were not submitted yet, the native session, the folder and the placement. The agent gets the next generation and the new launch version. A Codex worker gets its role arguments and actor tools again, and its child agents keep running. A floating pane comes back without a window when none is open to hold it.
- **What is skipped.** The agent that runs the command, agents that are set to stop at the end of their turn, workers that run a single task, agents without a launch record, agents on another Rex server, and agents whose CLI or folder is missing.
- **Trust.** A new version can ask for its hooks or folder to be trusted again. Dispatch watches each resumed pane for eight seconds, marks such an agent `waitingForTrust`, and adds it to the Attention Queue. It never answers the question itself.
- **Failures.** The agents after a failed one are still handled, and the command then ends with an error. An agent that was stopped and could not be resumed keeps its history. The next run with `--restart-outdated` resumes it.
- **Interrupted restarts.** Dispatch records that it will send `/exit` before it sends it. When the exit is only confirmed later, or the command itself was stopped, the next run finishes the restart. It never sends a second `/exit`, also when two runs overlap: an agent that still runs after the first one is reported, to be ended in its pane.
- **Lost launch answers.** When Rex did not answer the launch of a resumed agent, the next run looks for the native session among the processes on the host. It takes over a process that it finds, launches again when there is none, and leaves the agent alone when it cannot tell. It waits half a minute after the last try before it looks. `src/runtime/rex-launch-search.ts` holds the search.
- **Changed panes.** A pane whose process does not match the one that Dispatch launched gets no input. Start times are compared in local time, so an agent launched before the machine changed its time zone is skipped too.
- **Limits.** `/exit` is typed into the pane, so a draft that was left in its prompt is submitted with it, as with `dispatch agent stop`. A parent can be told that its worker ended before the worker is resumed. When the command ends before Rex says where it started a resumed agent, a later run takes that agent over without knowing its version, so this command does not list it as outdated again.

## Evidence

- **Verified on Linux, 2026-12-27:** the real command with a stand-in `codex`. The preview changed nothing, and `--confirm` ran `codex update` and read the new version from a new process.
- **Verified with a fake `npm`:** `codex update` of the real Codex 0.180.0, installed with npm, runs `npm install -g @openai/codex`.
- **Verified on Linux with Rex 1.0.1, 2026-12-27:** a stand-in `codex` in a `radio-test` session of a separate Rex server, launched as 9.0.0. After the version changed to 9.1.0, the real command waited for a captured `Stop` hook, sent `/exit`, and resumed the same session as generation 2 with launch version 9.1.0. It saw a trust question on the new screen and queued it for attention. An agent whose state neither the hooks nor Rex knew was deferred. An agent recorded as a worker was resumed with its role arguments, launch token and actor tools. An agent that took 45 seconds to exit got one `/exit`, was reported as still running, and was resumed by the first run after it ended. When the command was killed as the resumed agent started, a later run took that process over and did not start a second one. When two runs overlapped, the agent got one `/exit`. After the new version failed to start, a later run started it again.
- **Mocked only:** command choice for each install source, failures and version checks, in `__tests__/cli-update.test.ts`. Floating panes, failed resumes, message handoff and the skipped cases, in `__tests__/agent-restart.test.ts`. A session that runs twice, in another folder or outside Rex, in `__tests__/rex-launch-search.test.ts`.
- **Not verified:** a restart of a real `codex` or `claude` session, the Homebrew commands on a real Mac, and the real updaters of `claude`, `agy` and `amber`.
