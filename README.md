# Dispatch Next

Dispatch Next is the working successor project for Dispatch, anchored in Rex
and built as a Trails dogfood application with Bun and TypeScript.
It will connect native agent sessions through stable identity, inspectable
events, attention, and durable addressed messages.

Previously bootstrapped as Rex Radio. The working repository name is
`dispatch-next`; the final product and CLI names remain open.

Status: repository bootstrap and design. No Radio runtime is implemented yet.

## Direction

- Bun and TypeScript, with SQLite as the local source of truth.
- Native Claude/Codex adapters for identity, lifecycle evidence, and delivery.
- Shared CLI/MCP operations and a small fleet, timeline, and attention console.
- Durable inboxes with delivery evidence separate from acknowledgment and work.
- Independent stations across machines after the local path is proven.

Rex owns terminal hosting; native harnesses own their conversations. Dispatch Next adds
coordination without treating pane discovery as permission to control a session.

## Project notes

Start with [the project documentation](docs/project/README.md) for the current
direction, decisions, research, open questions, and next proof. Keep those notes
current as implementation changes the evidence.

Read [AGENTS.md](AGENTS.md) before working here. All Rex test execution must use
the explicitly targeted **`radio-test`** session to protect existing user work.

## Development

There is no package manifest, build, test suite, or runnable CLI yet.
Add only the tooling needed for the first verified slice.

Use `gh stack` for dependent pull requests, rooted on `main`. The initial
documentation branch demonstrates the workflow; see AGENTS.md for conventions.
