# Remote Operator MCP and Rex Tunneling

[DIS-147](https://linear.app/outfitter/issue/DIS-147) exposes Dispatch Next's full local Codex lifecycle over a bearer-authenticated Streamable HTTP MCP endpoint served by `bin/server.ts` (`worker` or `mcp-http` mode).

## Security model

- **Loopback by default**: `startOperatorMcpHttpServer` binds to `127.0.0.1` (`DEFAULT_OPERATOR_MCP_PORT = 7820`) and explicitly refuses wildcard binds (`0.0.0.0`, `::`, `[::]`, `*`).
- **Timing-safe bearer authentication**: Every `/mcp` request requires `Authorization: Bearer <token>` verified against `DISPATCH_MCP_BEARER_TOKEN` (minimum 24 characters) via SHA-256 + constant-time comparison (`crypto.subtle.timingSafeEqual` / `node:crypto` `timingSafeEqual`). Missing or mismatched tokens receive `401 Unauthorized` with `WWW-Authenticate: Bearer realm="dispatch-next"`.
- **Host & Origin boundary**: Built on `@ontrails/mcp/fetch` (`createFetchHandler`), enforcing strict `Host` and `Origin` checks before JSON-RPC dispatch.
- **Allowlist (`operatorHttpMcpAllowlist`)**:
  - Read & wait: `system.status`, `agent.list`, `agent.show`, `event.list`, `event.wait`, `runtime.agent.output`, `runtime.workspace.activity`
  - Write & lifecycle: `runtime.agent.start`, `runtime.agent.launch`, `runtime.agent.attach`, `runtime.agent.detach`, `runtime.agent.focus`, `runtime.agent.stop`
  - Operator messaging (`inbox.list`, `message.show`, `message.send`) was listed here until 2026-12-26, but every call was refused because those trails are CLI-only. They are no longer offered ([DIS-204](https://linear.app/outfitter/issue/DIS-204)).

## Primary transport: private Rex forwarding (`rex forward`)

Keep the worker station bound strictly to loopback (`127.0.0.1:7820`) on the Mac Mini and tunnel it over Rex's private transport (`rex forward` / `com.superlogical.tunnel.*`) from the Mac Studio:

```sh
# On the worker station (Mac Mini):
DISPATCH_MCP_BEARER_TOKEN="<32-byte-secret>" \
  bun bin/server.ts worker

# On the controlling machine (Mac Studio):
rex --server mini forward -L 127.0.0.1:7820:127.0.0.1:7820
```

## Optional direct tailnet bind (`DISPATCH_MCP_BIND`)

When running inside a private Tailscale/WireGuard tailnet without `rex forward`, bind explicitly to the machine's tailnet interface IP (never `0.0.0.0`):

```sh
DISPATCH_MCP_BIND="100.64.0.12" \
DISPATCH_MCP_PORT="7820" \
DISPATCH_MCP_BEARER_TOKEN="<32-byte-secret>" \
  bun bin/server.ts worker
```

## Client configuration

### Codex CLI

```sh
export DISPATCH_MCP_BEARER_TOKEN="<32-byte-secret>"
codex mcp add dispatch-mini \
  --url http://127.0.0.1:7820/mcp \
  --bearer-token-env-var DISPATCH_MCP_BEARER_TOKEN
```

### Claude Code

```sh
export DISPATCH_MCP_BEARER_TOKEN="<32-byte-secret>"
claude mcp add --transport http dispatch-mini http://127.0.0.1:7820/mcp \
  --header "Authorization: Bearer ${DISPATCH_MCP_BEARER_TOKEN}"
```

## Upgraded `event.wait`

`event.wait` supports exact repeatable target states (`until: ['idle', 'done', 'blocked', 'exited', ...]`), never matches `'unknown'` unless explicitly requested, supports `afterCompletionSeq` for monotonic `completion_seq` waits, supports `children: 'all' | 'any'` to await owned child workers, and returns a bounded check-in receipt (`timedOut: true`, live `blockId`/`sessionId`/`state`/`completionSeq`) on timeout without disturbing the running worker. Optional `includeTranscript: true` and `includeScreen: true` attach bounded last-turn transcript or explicit `com.superlogical.terminal.format` debug snapshots on return.

## Signed Lifecycle Standard Webhooks and Outpost Wake Bridge (`DIS-148`)

[DIS-148](https://linear.app/outfitter/issue/DIS-148) adds durable, signed Standard Webhooks delivery (`src/events/webhooks.ts`) and an Outpost wake bridge (`src/events/outpost-bridge.ts`):

- **Normalized lifecycle events**: `session.started`, `session.working`, `session.turn_stopped`, `session.blocked`, `session.replied`, and `session.exited`, each carrying a reserved `correlationId` field for end-to-end tracing across Rex → Dispatch → Outpost → reply.
- **Standard Webhooks headers**: `webhook-id` (stable SHA-256 `msg_*` deduplication ID across retries), `webhook-timestamp` (Unix seconds), and `webhook-signature` (`v1,<base64 HMAC-SHA256>`, supporting `whsec_` base64 secrets and raw secrets).
- **Durable retry & SSRF guards**: Persists deliveries in SQLite (`webhook_deliveries`) with bounded exponential backoff on `5xx`, network and DNS lookup errors, immediately stops retrying on `4xx` / `410 Gone`, refuses redirects (`redirect: 'error'`), and enforces HTTPS + non-metadata/non-private-network SSRF checks on non-loopback URLs, including IPv4 addresses carried in IPv4-mapped, IPv4-compatible, NAT64 and 6to4 IPv6 addresses (with explicit `DISPATCH_WEBHOOK_ALLOW_PRIVATE=1` for private tailnet endpoints).
- **Outpost SEP-3415 wake bridge (`POST-54`)**: Point `DISPATCH_WEBHOOK_URL` and `DISPATCH_WEBHOOK_SECRET` at the Outpost wake bridge (`createOutpostWakeBridgeHandler`), which verifies Standard Webhooks signatures, deduplicates `webhook-id`, and emits `dispatch.<kind>` SEP-3415 MCP Events wakes so ChatGPT desktop receives reactive notifications without Dispatch implementing OAuth 2.1 in Phase 1.

```sh
DISPATCH_WEBHOOK_URL="https://outpost.example.com/webhooks/dispatch" \
DISPATCH_WEBHOOK_SECRET="whsec_..." \
  bun bin/server.ts worker
```

## Opt-in Local Claude Code Stdio Lifecycle Channel Shim

Interactive Claude Code sessions opting into `--dangerously-load-development-channels` can subscribe directly to local Dispatch lifecycle transitions via `bin/claude-channel.ts --lifecycle` (`src/channel/lifecycle-channel.ts`), which emits `notifications/claude/channel` wakes carrying `correlation_id`, `event_id`, `kind`, `station_id`, `conversation_id`, `provider`, and `block_id`. Standard non-channel Claude Code sessions continue to use `event.wait` and `Stop` hook notices with zero extra configuration.

