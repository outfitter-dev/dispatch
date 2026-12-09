# Remote Operator MCP and Rex Tunneling

[DIS-147](https://linear.app/outfitter/issue/DIS-147) exposes Dispatch Next's full local Codex lifecycle over a bearer-authenticated Streamable HTTP MCP endpoint served by `bin/server.ts` (`worker` or `mcp-http` mode).

## Security model

- **Loopback by default**: `startOperatorMcpHttpServer` binds to `127.0.0.1` (`DEFAULT_OPERATOR_MCP_PORT = 7820`) and explicitly refuses wildcard binds (`0.0.0.0`, `::`, `[::]`, `*`).
- **Timing-safe bearer authentication**: Every `/mcp` request requires `Authorization: Bearer <token>` verified against `DISPATCH_MCP_BEARER_TOKEN` (minimum 24 characters) via SHA-256 + constant-time comparison (`crypto.subtle.timingSafeEqual` / `node:crypto` `timingSafeEqual`). Missing or mismatched tokens receive `401 Unauthorized` with `WWW-Authenticate: Bearer realm="dispatch-next"`.
- **Host & Origin boundary**: Built on `@ontrails/mcp/fetch` (`createFetchHandler`), enforcing strict `Host` and `Origin` checks before JSON-RPC dispatch.
- **CLI/MCP parity allowlist (`operatorHttpMcpAllowlist`)**:
  - Read & wait: `system.status`, `agent.list`, `agent.show`, `event.list`, `event.wait`, `inbox.list`, `message.show`, `runtime.agent.output`, `runtime.workspace.activity`
  - Write & lifecycle: `message.send`, `runtime.agent.start`, `runtime.agent.launch`, `runtime.agent.attach`, `runtime.agent.detach`, `runtime.agent.focus`, `runtime.agent.stop`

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
