# Dispatch Next

Dispatch Next is the working successor project for Dispatch, anchored in Rex
and built as a Trails dogfood application with Bun and TypeScript. It connects
native agent sessions through stable identity, inspectable events, attention,
durable addressed messages, and provider-specific local delivery routes.

Previously bootstrapped as Rex Radio. The working repository name is
`dispatch-next`; the final product and CLI names remain open.

Status: runnable Trails foundation, an internal SQLite identity store, durable
local observation, and read-only agent/event inspection through CLI and MCP.
The identity store persists scoped native conversation mappings, aliases, fork
lineage, and runtime-binding generations. The CLI can import bounded native
metadata into a durable event journal and conservative projections. Codex native
queue delivery and the experimental Claude session channel are implemented;
native runtime ownership remains external and every target still requires fresh
preflight before delivery.

The [bounded local exchange proof](docs/project/proofs/2026-10-27-local-exchange.md)
records native Claude/Codex recipient read, ACK, and reply evidence, duplicate
fencing, synthetic unknown-outcome handling, and isolated cleanup. A repeatable
[opt-in operator fixture](fixtures/local-exchange/README.md) accompanies it.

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
direction, decisions, research, open questions, and qualified proofs. Keep those notes
current as implementation changes the evidence.

Read [AGENTS.md](AGENTS.md) before working here. All Rex test execution must use
the explicitly targeted **`radio-test`** session to protect existing user work.

## Development

The foundation is qualified with Bun 1.4.2 and exact `@ontrails/*` 0.5.0
packages. Install from the committed lockfile:

```bash
bun install --frozen-lockfile
```

The CLI exposes four public read contracts:

```bash
bun bin/cli.ts system status
bun bin/cli.ts agent list --limit 20
bun bin/cli.ts agent show --id rs_...
bun bin/cli.ts event list --agent-id rs_... --limit 100
```

`system.status` reports `implementationStatus: "local-messaging"`, the two
implemented native routes, and `runtimeOwnership: "external"`. This reports
route implementation, not current native-owner readiness. Agent inspection
likewise reports `readiness: "requires-preflight"` even for a stored managed
binding. The stdio MCP surface exposes the same four reads; observation import
remains CLI-only. Start MCP with:

```bash
bun bin/mcp.ts
```

Use the [hosted invocation guide](fixtures/hosted-connector/README.md) to start the Dispatch server, inspect pending invocations, and approve the synthetic probe locally.

Run the complete non-mutating check suite with:

```bash
bun run verify
```

When trail contracts or overlays change, regenerate and validate the committed
topology artifact:

```bash
bun run compile --permit '{"actors":[],"id":"local-dev","scopes":["topo:write"]}'
bun run validate
```

`compile` is intentionally separate because it updates `trails.lock`. CI installs
with the lockfile frozen and runs the same typecheck, lint, format, topology,
build, test, and Warden checks as `verify`.

Use `gh stack` for dependent pull requests, rooted on `main`. The initial
documentation branch demonstrates the workflow; see AGENTS.md for conventions.
