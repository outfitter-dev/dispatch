# Dispatch

Local and remote agent control plane backed by [Rex](https://www.superlogical.com/rex), built with Bun, TypeScript, SQLite, and [Trails](https://github.com/outfitter-dev/trails).

Dispatch gives every Codex, Claude, and ACP agent session stable identity, durable lifecycle observation, explicit attention triage, addressed inbox correspondence with verified delivery receipts, a live TUI and floating Rex dashboard, a bearer-authenticated Streamable HTTP MCP operator surface, signed Standard Webhooks, and a first-class [Amber](https://github.com/rawnly/amber) Rex plugin.

> Looking for the archived Python v0.13 implementation? See [`outfitter-dev/dispatch-legacy`](https://github.com/outfitter-dev/dispatch-legacy).

## Install

### Homebrew (macOS & Linux)

```bash
brew install outfitter-dev/tap/dispatch
dispatch --version
dispatch doctor
```

If you previously installed legacy Python `outfitter-dispatch` via `uv`, remove it so Homebrew `dispatch` is first on `PATH`:

```bash
uv tool uninstall outfitter-dispatch
```

### Rex Plugin via Amber

Add Dispatch to your `~/.config/rex/init.lua` inside `amber.setup({ plugins = { ... } })`:

```lua
{ "outfitter-dev/dispatch", main = "dispatch", opts = {} }
```

Then install and verify:

```bash
amber install
rex config check
```

See [rex/README.md](rex/README.md) for all 7 registered `dispatch_*` palette actions and options.

## Quick Start

### 1. Start a worker host server

On a worker machine (e.g. a Mac mini running Codex sessions):

```bash
dispatch server start
# or run in the background:
dispatch up
dispatch server status
dispatch down
```

`dispatch server start` persists a `0600` config and bearer token in `~/.config/dispatch/config.json`, runs the continuous hook-ingesting worker daemon, and serves the bearer-authenticated Streamable HTTP operator MCP on `127.0.0.1:7820` (pass `--tunnel` to also start `rex forward`). The config's [`workspace` settings](docs/project/rex-workspace.md#workspace-settings) choose the Rex session that holds workers and whether the TUI gets a tab there. `--host-name <name>` is saved for later starts once the server has started; a name that was not used before registers a new host, and existing agents stay with the host they were started on. With `--daemon` it returns once the server answers, and fails with the log path if the server exits first. When a recorded server does not answer, `status`, `stop` and `start` say that its state is unknown, leave its record in place and exit non-zero.

### 2. Open the live TUI and Attention Queue

```bash
dispatch tui
# or as a labeled tab in the Dispatch-owned Rex session:
dispatch tui --tab
```

Toggle the floating Rex Dashboard from the CLI or Rex command palette (`dispatch_toggle_float` / `dispatch_attention_queue`):

```bash
dispatch dashboard --server unix:///path/to/rex.sock --session-id <session>
```

While the Dispatch session has no window to float over, the same command opens the labeled tab.

### 3. Launch agents and wire Claude Code channels

```bash
# Install Codex/Claude hook capture
dispatch setup codex

# Register the Claude Code lifecycle channel (local or remote over Rex tunnel)
dispatch setup claude --scope local
dispatch setup claude --remote http://127.0.0.1:7820/mcp --token "$TOKEN"
# A saved token stays with its URL: pass --token again when you switch --remote.
# Setup edits one scope. It stops when the other scope's entry has its own token and
# names no remote, since saving another remote would move it: name its remote first.

# Launch a channel-wired Claude session (passes --dangerously-load-development-channels automatically)
dispatch new claude
dispatch new claude --observe-only
# With --observe-only or --remote, the channel command and environment come from
# Dispatch or your ~/.claude.json entry, not from the project's .mcp.json

# Cold-start a managed Codex worker
# A name stays with its worker, so give each one its own
dispatch new codex --name branch-review --cwd /path/to/repo --text "Review the branch"

# Start it in a role from ~/.config/dispatch/templates/reviewer.md
dispatch new codex --template reviewer --cwd /path/to/repo --text "Review the branch"
```

Or install the plugin, which brings the hooks and a skill that tells the agent how to use Dispatch:

```bash
# Claude Code
claude plugin install dispatch --marketplace outfitter-dev/dispatch

# Codex, which asks you to review the hooks with /hooks before they run
codex plugin marketplace add outfitter-dev/dispatch && codex plugin add dispatch@dispatch
```

The plugin runs the `dispatch` that is installed on the machine. If `dispatch setup codex` has registered hooks as well, Claude Code still records each event once. Codex runs every hook you approve, so approve only one set there, or each event is recorded twice.

A role template is a Markdown file on the host. The text is what the worker is told first, and your prompt follows it. Settings between `---` lines are optional:

```markdown
---
description: Reads a branch and reports findings
args: [--model, gpt-5, --sandbox, read-only]
mode: oneshot
---

You review code. Change nothing, and report each finding with its file and line.
```

`args` are options for the `codex` command and their values, at most 4,096 characters together. A prompt or a subcommand is refused, and so are `--cd`, `--worktree`, `--remote`, `--cloud` and `--env`, because the call that starts the worker decides where it runs, and `--no-alt-screen`, which Dispatch sets. Write the value of an option that Dispatch does not know as `--option=value`. `mode` (`interactive` or `oneshot`), `placement` (`detached`, `float` or `window`) and `readinessTimeoutMs` apply when the call that starts the worker does not set them, and come before your configuration's `windowless`. Any other setting is refused. File names use lowercase letters, digits and hyphens. `dispatch runtime agent start` and its MCP tool take the same role as `template`.

### 4. Flat operator commands & structured Trails groups

```bash
dispatch list [--include-archived]
dispatch get <agent-id>
dispatch archive <agent-id>
dispatch unarchive <agent-id>
dispatch send ...
dispatch stop ...
dispatch tail ...
dispatch watch ...
dispatch attach ...
dispatch focus ...
dispatch mcp
dispatch versions
dispatch update
dispatch doctor
```

Run `dispatch --help` or `dispatch <command> --help` for full options.

### Teach an agent to use Dispatch

`dispatch skill` (or `dispatch --skill`) prints a usage guide for agents that matches the installed version: how to start, watch, message and stop other sessions, how to answer as a managed session, and every command and MCP tool. The command and tool lists come from the same contract that the CLI and MCP servers use. Save the output as a skill file, or have the agent run the command when it needs the guide.

### Check versions

`dispatch versions` reports the installed version, path and install source of `codex`, `claude`, `agy`, `rex`, `amber` and `dispatch`, the latest published version of each, and whether an update is available. It reads the copy that Dispatch launches: the one on `PATH`, or `DISPATCH_AGY_PATH` for `agy`. It also lists live agents whose CLI has been updated since Dispatch launched them, which `dispatch get <agent-id>` shows as `cliVersion.outdated`. A version that cannot be read is `null`.

Latest versions come from where each vendor publishes them (the npm registry, GitHub releases, or the vendor's own download service) and are cached for six hours in the Dispatch state directory. Being offline is never an error: the last known version is reported with the time it was checked. `--refresh` checks again now. `dispatch tui`, `dispatch server start` and `dispatch doctor` mention available updates without waiting for the network. Set `DISPATCH_NO_UPDATE_CHECK=1` to stop those notices and every request for a latest version except an explicit `--refresh`.

### Update the CLIs

`dispatch update` shows how it would update `codex`, `claude`, `agy`, `amber` and `dispatch` on this host, and which live agents still run an older version. It changes nothing until you add `--confirm`. Name one CLI to update only that one:

```bash
dispatch update
dispatch update codex --confirm
```

Each copy is updated the way it was installed: with the Homebrew that owns it, in the same global npm or Bun folder, or with the CLI's own updater. Dispatch then asks the new copy for its version, and exits with an error if an updater fails or the copy no longer answers. A copy that Dispatch should not touch is reported as `manual` with the reason, such as a source checkout, or a system package that may need `sudo`. `--dry-run` previews even when `--confirm` is present.

Live agents keep running the version they started with. Add `--restart-outdated` to move them to the new one:

```bash
dispatch update --restart-outdated
dispatch update codex --confirm --restart-outdated
```

Each agent is stopped once its turn has ended and then resumed in the same session, with its ID and inbox unchanged. Dispatch waits up to ten minutes for busy agents (`--restart-wait-seconds` changes that) and leaves those alone that are still busy. If the new version asks for trust, the agent is marked in the result and appears in the Attention Queue.

A running Dispatch server keeps its version until you restart it. Codex's own updater can restart its background server.

## Development

```bash
bun install --frozen-lockfile
bun run verify
```

## License

[MIT](LICENSE)
