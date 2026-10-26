# Rex Radio

Rex Radio (`rexr`) is a planned local agent operations service backed by Rex.
It will connect native agent sessions through stable identity, inspectable
events, attention, and durable addressed messages.

Status: repository bootstrap and design. No Radio runtime is implemented yet.

## Direction

- Bun and TypeScript, with SQLite as the local source of truth.
- Native Claude/Codex adapters for identity, lifecycle evidence, and delivery.
- Shared CLI/MCP operations and a small fleet, timeline, and attention console.
- Durable inboxes with delivery evidence separate from acknowledgment and work.
- Independent stations across machines after the local path is proven.

Rex owns terminal hosting; native harnesses own their conversations. Radio adds
coordination without treating pane discovery as permission to control a session.

## Project notes

Start with [the project documentation](docs/project/README.md) for the current
direction, decisions, research, open questions, and next proof. Keep those notes
current as implementation changes the evidence.

Read [AGENTS.md](AGENTS.md) before working here. All Rex test execution must use
the explicitly targeted **`radio-test`** session to protect existing user work.

## Development

There is no package manifest, build, test suite, or runnable `rexr` command yet.
Add only the tooling needed for the first verified slice.

Use `gh stack` for dependent pull requests, rooted on `main`. The initial
documentation branch demonstrates the workflow; see AGENTS.md for conventions.
